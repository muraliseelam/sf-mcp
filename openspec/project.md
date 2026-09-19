# sf-mcp — project context

An MCP server that exposes a Salesforce org to any MCP client. Two properties are the
whole point of it; everything else in the design follows from them.

1. **Hard context bounds on every response.** An agent that runs `sf data query` against a
   50,000-row object fills its context window and the session ends. Every response this
   server emits is proven to fit a token budget _before_ it is sent.
2. **Zero credential handling of its own.** The server never sees, stores or writes a
   credential. All org access goes through the Salesforce CLI's auth store, behind a single
   provider seam.

`docs/DESIGN.md` is the historical design record and does not need to be read to work here.
This file is the working context.

---

## Architecture

Three seams carry the whole design. Nothing else is load-bearing.

### 1. `OrgProvider` — the only thing that touches Salesforce

`src/salesforce/orgProvider.ts` declares it. `src/salesforce/salesforceOrgProvider.ts` is
the only implementation, and it is deliberately thin: it fetches inputs and builds
connections, nothing more. Tests mock this seam and **nothing else**, which is what makes
"no test touches a live org" a property of the architecture rather than of discipline.

The seam is **split by side effect, on purpose**:

| Interface            | Reached through    | Holds                                                 |
| -------------------- | ------------------ | ----------------------------------------------------- |
| `OrgConnection`      | `OrgProvider`      | reads only — query, describe, listMetadata, limits, … |
| `OrgWriteConnection` | `WriteOrgProvider` | side effects only, each enqueue-and-return            |

`OrgConnection` has **no** `create`/`update`/`delete`/`sobject`/`deploy` member and
`OrgProvider` has **no** `getWriteConnection`. A Tier 0 tool body holds a `ToolContext`
and an `OrgSession`, so naming any write member from one is a **compile error**. The tier
boundary is checked by `tsc` on every build, not by review. Preserve this when adding
anything: a new side effect goes on `OrgWriteConnection`, never on `OrgConnection`.

All _decisions_ live in pure modules — `orgResolution.ts`, `orgIdentity.ts`, `query.ts`,
`describe.ts`, `metadata.ts`, `deploy.ts`, `apex.ts`, `polling.ts` — so the untested real
adapter stays as thin as possible. **Put logic in a pure module; put wiring in the adapter.**

### 2. `defineTool` — the only place a response is built

`src/tools/runtime.ts`. A tool is a _body_ that returns items; `defineTool` turns a body
into an MCP result, and it is the only thing that does. It handles, once, for every tool:

- org resolution (`resolveSession`),
- argument validation against the tool's own Zod schema **inside the handler** — the MCP
  SDK also validates, but the handler is the seam tests, resources and future transports go
  through,
- error rendering (`SfMcpError` → `code` / `message` / `remediation` text),
- telemetry,
- and the **budget proof** on the _serialized_ envelope.

A tool declares its page items with `pageOutcome(data, key, truncation, apiCalls)`. The
fit-proof then sheds whole trailing **items** so the page stays a valid prefix. A result
with no sheddable items that does not fit is refused with `RESULT_TOO_LARGE` — it is never
emitted as `data: null`.

`src/tools/writeRuntime.ts` wraps `defineTool` for tiers 1 and 2. It never duplicates it,
so a write tool gets the same validation, envelope and budget proof, plus the gates in one
fixed order: **tier → production → API headroom → open the write connection**. The write
connection is opened last, so a refused call never opens one.

### 3. `BudgetedWriter` — the bound

`src/context/budget.ts`. Items are offered one at a time and refused when they would
breach the cap; a serialized string is never trimmed, because that produces broken JSON.
`createWriter(ctx, org, extraReserveTokens)` sizes the writer: `metaReserveTokens` covers
`meta` plus an empty `data`, and `extraReserveTokens` covers everything else a tool puts in
`data` (a summary, a `nextStep`). Under-reserving is not cosmetic — the cursor was computed
from the longer page, so shed rows vanish from a paged walk entirely.

Cursors (`src/context/cursor.ts`) are opaque, stateless, bound to the org **and** to the
exact argument set, expire after 15 minutes, and survive mid-batch resume.

### Layout

```
src/bin, src/commands   two front doors (npx sf-mcp, sf mcp start), no logic of their own
src/config.ts           pure: argv + env + cwd -> frozen ServerConfig
src/server/             buildServer (no side effects), registry, instructions, resources
src/tools/              runtime.ts, writeRuntime.ts, one file per tool, index.ts = catalog
src/salesforce/         orgProvider.ts (the seam) + pure shaping modules + the thin adapter
src/safety/             tiers.ts, writeGate.ts (two-phase confirmation)
src/context/            budget.ts, cursor.ts
src/soql/               hand-written lexer + whitelist validator
src/transports/         stdio, streamable HTTP + SSE fallback, pure routing/guards
src/telemetry/          opt-in, endpoint unset, provably inert
test/unit, test/integration, test/fixtures, test/bench
```

---

## Invariants

These hold for every line of code in this repo. Violating one is worse than not shipping
the feature.

- **Every response is budget-bounded** against the _serialized_ envelope. Previews,
  progress reports and every error path included. There is no exemption.
- **Refuse rather than mislead.** A result that cannot fit is `RESULT_TOO_LARGE`. Never
  emit a truncated thing that reads as complete. Never emit `data: null`.
- **Every tool description names the cheaper path** a model should prefer instead.
- **Every failure names both the failure and the fix.** `remediation` is part of the API
  surface: it is written for a model to _act_ on. "Check your configuration" is a bug.
- **No tool handles credentials.** All org access goes through `OrgProvider`.
- **No test touches a live org, the network, or a real timer.** Inject the clock
  (`ctx.now`, `ctx.sleep`; `virtualClock()` in `test/fixtures/harness.ts`).
- **Read-only by default.** `--allow-write` admits Tier 1; Tier 2 needs its own flag.
  Production writes are refused unless `--allow-production-write` is explicit. An
  **unidentifiable org is treated as production** — we fail closed and we say that we did.
- **Tools above the enabled tier are not registered at all.** They are absent from
  `tools/list`; the server `instructions` name the flag that would enable them.
- **Correctness beats performance.** Any ambiguity, dynamic reference or unparseable
  construct degrades to the conservative behaviour. Fallbacks are explicit, logged and
  configurable — never silent.
- **Never claim adopters, users, downloads, or any number not measured** by a committed,
  reproducible script.

### Safety tiers

| Tier | Meaning                                                              | Flag                                                     |
| ---- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| 0    | read-only                                                            | always on                                                |
| 1    | side-effecting, non-persisting (`deploy_validate`, `run_apex_tests`) | `--allow-write`                                          |
| 2    | mutating (`execute_anonymous_apex`, `dml_records`)                   | `--allow-write` + its own flag, + two-phase confirmation |

Tier 1 is not Tier 0 because a check-only deploy takes an org-wide deploy lock and a test
run spends async Apex against daily limits.

### Two-phase confirmation (Tier 2)

`src/safety/writeGate.ts` — reuse it, never reimplement it. Phase one returns a plan and
`confirmationToken`; phase two recomputes the plan from the _current_ arguments and
requires an exact match. The token is `sha256(canonicalJson(plan minus token) + orgId18 +
processNonce)` — a hash of the plan, not a random handle, so it _is_ the statement "this
exact set of effects was approved". The `processNonce` is random per process, so a token
never survives a restart. Five-minute expiry. Mismatch → `CONFIRMATION_MISMATCH`,
expiry → `CONFIRMATION_EXPIRED`, absent → `CONFIRMATION_REQUIRED`.

---

## Conventions

- **TypeScript strict.** No `any` without an adjacent comment justifying it; no
  `@ts-ignore`/`@ts-expect-error` without one. `exactOptionalPropertyTypes` is on, which is
  why optional fields are spread conditionally (`...(x === undefined ? {} : { x })`).
- **Pure functions and injected dependencies.** No module-level mutable state anywhere in
  `src/`. Every dependency arrives through `ServerDeps` / `ToolContext`.
- **Errors:** throw `SfMcpError` with a code from the closed enum in `src/errors.ts`, an
  actionable message naming the offending thing, and a remediation that is a literal
  command or edit. Never swallow. No bare `catch {}` — a deliberately-ignored cause is
  bound and `void`ed with a comment saying why.
- **Comments explain _why_.** The existing prose density is the house style: a reader who
  has never seen this repo should understand the reasoning, not just the mechanics.
- **Tests:** Vitest. Every exported function has unit tests; behaviour and edge cases, not
  lines. `test/fixtures/harness.ts` builds a real catalog over a fake org — exercise tools
  through `handler`, the same entry point the SDK calls. Fixtures are hostile-scale by
  design (50,000 rows in real 2,000-row batches, a 900-field describe, a 10,000-component
  listing, three real errors behind 4,000 successes).
- **Commits:** Conventional Commits, semantic-release compatible, breaking changes with `!`
  and a `BREAKING CHANGE:` footer. **No AI attribution**: no `Co-authored-by` trailer naming
  an assistant, no session links, no generated-by lines in code or docs. The author is the
  person who reviewed and committed the change.
- **Salesforce:** `sf` CLI v2 plugin architecture (`@salesforce/sf-plugins-core`), never
  sfdx v7 style. `@salesforce/core` for auth and its Connection, which is how the
  Metadata and Tooling APIs are reached. Support
  source-tracked **and** non-tracked orgs. Design for 10,000+ components and 5,000+ Apex
  classes — nothing O(n²) over components. Batch Metadata API calls; surface
  remaining-limit information rather than failing opaquely.

## Environment

- **Windows PowerShell.** No `&&`, no `||`, no heredoc. Chain with `;`, gate with
  `if ($?) { ... }`.
- **LF line endings are pinned** (`.gitattributes`). Use edit tools; PowerShell string
  replacement has silently failed on this repo.
- Run `npm run format:write` **before** `npm run check` — `prettier --check` is part of the
  gate and new files routinely fail it.
- `npm run check` = lint + format + typecheck + test + build. Both green before every
  commit; never leave the tree dirty between changes.
- The full suite runs in about a minute. Run it often.
- `npx tsx` is available for probe scripts. Delete them when done.

## Decisions already made — do not reopen

| Question                | Decision                                                                         |
| ----------------------- | -------------------------------------------------------------------------------- |
| Tier 2 tools            | Build both `execute_anonymous_apex` and `dml_records`, behind the gate.          |
| Package name            | `@muraliseelam/sf-mcp`. The `sf` plugin ships from the **same** package.         |
| `@salesforce/apex-node` | Keep it. Do not swap for the raw Tooling API.                                    |
| Telemetry               | Leave inert. Endpoint configurable and unset. Document how one would be set.     |
| HTTP auth               | Bearer token **required** whenever `--allow-remote` is set.                      |
| Publishing              | Prepare everything; publish nothing. `npm publish --dry-run` is the finish line. |
