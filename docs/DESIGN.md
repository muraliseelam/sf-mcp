# sf-mcp — Design

**Status:** Approved and implemented through milestone 8 of §15. Corrections made
while implementing are marked inline and collected in §17.
**Date:** 2026-09-07, corrected 2026-09-08
**Scope of this document:** data model, algorithms, failure modes, fallback rules,
and the reasoning behind the model-facing tool descriptions.

---

## 1. Problem

An LLM agent that wants to help with a Salesforce org today has three bad options:

1. Shell out to the `sf` CLI and parse human-formatted output. Fragile, and the
   output is unbounded — `sf data query` on a 50k-row object will fill the agent's
   entire context window and end the session.
2. Hand the agent org credentials. Unacceptable in any org that matters.
3. Hand-roll a wrapper per client. Nobody does this twice.

`sf-mcp` is an MCP server that exposes a Salesforce org to any MCP client
(Claude Desktop, Claude Code, Cursor, Copilot, Windsurf) with:

- **zero credential handling of its own** — it borrows the Salesforce CLI's auth store,
- **zero install ceremony** — `npx @<scope>/sf-mcp`, or `sf mcp start` if you already
  have the CLI,
- **hard context bounds on every single response** — this is the differentiator and the
  hardest requirement in this document.

## 2. Non-goals

- Implementing OAuth, a device flow, a JWT flow, or any credential storage. If the
  Salesforce CLI cannot resolve the org, neither can we, and we say so.
- Being a general Salesforce ORM or replacing `sf`/`sfdx` for humans.
- Destructive metadata operations (`destructiveChanges.xml`, mass delete). Explicitly
  out of scope for v1; see §9.4.
- Caching org data to disk. All caches are in-memory and die with the process.

---

## 3. Architecture

```mermaid
flowchart TB
  subgraph clients["MCP clients"]
    CD["Claude Desktop"]
    CC["Claude Code"]
    CU["Cursor / Copilot / Windsurf"]
  end

  subgraph front["Front doors (same server core)"]
    NPX["npx @scope/sf-mcp<br/>(stdio)"]
    HTTP["--http<br/>(streamable HTTP + SSE)"]
    SFCLI["sf mcp start<br/>(sf-plugins-core)"]
  end

  subgraph core["Server core"]
    REG["ToolRegistry<br/>(tier-filtered by flags)"]
    BUD["ResponseBudget<br/>(token cap + cursors)"]
    GATE["WriteGate<br/>(2-phase confirm)"]
    TEL["Telemetry (opt-in)"]
  end

  subgraph sfl["Salesforce layer (single injected interface)"]
    ORGP["OrgProvider"]
    CONN["Connection (jsforce)"]
  end

  subgraph auth["Auth — read only, never written"]
    STORE["~/.sfdx + ~/.sf<br/>StateAggregator / AuthInfo"]
  end

  ORG[("Salesforce org<br/>REST · Tooling · Metadata")]

  CD --> NPX
  CC --> NPX
  CU --> NPX
  CU --> HTTP
  NPX --> REG
  HTTP --> REG
  SFCLI --> REG
  REG --> GATE --> BUD --> ORGP
  REG -.-> TEL
  ORGP --> STORE
  ORGP --> CONN --> ORG
```

Everything above `OrgProvider` is pure and unit-testable with no network. `OrgProvider`
is the single seam we mock. There is no module-level mutable state anywhere; the server
is constructed by a factory that takes its dependencies explicitly.

### 3.1 Repo layout

```
src/
  server/
    createServer.ts        # buildServer(deps, config) -> McpServer. No side effects.
    instructions.ts        # the MCP `instructions` string (see §9.5)
    registry.ts            # tool registration, tier filtering
  transports/
    stdio.ts
    http.ts                # streamable HTTP + SSE fallback
  salesforce/
    orgProvider.ts         # interface + real impl (@salesforce/core)
    orgIdentity.ts         # production detection, org fingerprint
    describe.ts  metadata.ts  query.ts  apex.ts  deploy.ts  limits.ts
  context/
    budget.ts              # token estimation + truncation
    cursor.ts              # opaque continuation tokens
    summarize.ts           # field ranking, shape reduction
  soql/
    lexer.ts  guard.ts     # injection + DML rejection (§8.3)
  flow/
    parse.ts  explain.ts   # Flow XML -> ordered steps
  tools/                   # one file per tool: schema + description + handler
  telemetry/
  bin/
    sf-mcp.ts              # npx entry
commands/
  mcp/start.ts             # sf CLI plugin entry (same buildServer call)
test/
  unit/  fixtures/  integration/  bench/
docs/
  DESIGN.md  TOOL_DESCRIPTIONS.md
```

`bin/sf-mcp.ts` and `commands/mcp/start.ts` both do nothing but parse flags and call
`buildServer(...)` + a transport. Two front doors, one binary, zero duplicated logic.

---

## 4. Data model

Core types. All tool results are one of these shapes; nothing returns a bare blob.

```ts
/** Every tool result carries its own truncation story. Non-optional on purpose. */
interface Envelope<T> {
  data: T;
  meta: {
    org: { alias: string; username: string; instanceUrl: string; isProduction: boolean };
    truncation: TruncationNote | null;
    apiCalls: number; // consumed by this call
    limitsRemaining?: { apiRequests: { used: number; max: number } };
  };
}

interface TruncationNote {
  returned: number;
  withheld: number | 'unknown'; // 'unknown' when the API cannot give a total
  reason: 'row-cap' | 'token-budget' | 'field-cap' | 'component-cap';
  cursor: string | null; // opaque; pass back as `cursor` to continue
  hint: string; // model-facing, e.g. "Add a WHERE clause or pass cursor"
}

interface OrgIdentity {
  orgId18: string;
  isSandbox: boolean;
  trialExpirationDate: string | null;
  organizationType: string;
  instanceName: string;
  /** production == !isSandbox && trialExpirationDate == null. See §8.2. */
  isProduction: boolean;
  /** true when we could not determine identity and defaulted to production. */
  assumedProduction: boolean;
}

/** Returned by every mutating tool before it does anything. */
interface ChangePlan {
  kind: 'deploy' | 'apex-test' | 'anonymous-apex' | 'dml';
  targetOrg: { alias: string; orgId18: string; isProduction: boolean };
  summary: string; // one line, human + model readable
  effects: ChangeEffect[]; // itemized, never elided
  reversible: boolean;
  requiresProductionFlag: boolean;
  confirmationToken: string; // see §8.5
  expiresAt: string; // ISO, +5 min
}

interface ChangeEffect {
  verb: 'create' | 'update' | 'delete' | 'execute' | 'enqueue';
  target: string; // "ApexClass:AccountService"
  detail?: string;
}
```

### 4.1 Errors

One error type, thrown, never swallowed:

```ts
class SfMcpError extends Error {
  constructor(
    readonly code: SfMcpErrorCode, // discriminated, stable, documented
    message: string, // actionable, names the offending thing
    readonly remediation: string, // the literal command or edit to make
    readonly cause?: unknown,
  ) {
    super(message);
  }
}
```

Codes: `NO_ORGS_AUTHENTICATED`, `ORG_NOT_FOUND`, `WRITE_NOT_ALLOWED`,
`PRODUCTION_WRITE_NOT_ALLOWED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_EXPIRED`,
`CONFIRMATION_MISMATCH`, `SOQL_REJECTED`, `CURSOR_INVALID`, `CURSOR_ORG_MISMATCH`,
`API_LIMIT_EXHAUSTED`, `METADATA_UNPARSEABLE`, `RESULT_TOO_LARGE`,
`PATH_OUTSIDE_PROJECT`, `INVALID_ARGUMENT`, `NOT_FOUND`, `UPSTREAM_ERROR`.

> **Correction (milestone 4).** The last four were missing from this list as
> first written, and the enum is closed, so the omission was a real gap rather
> than an oversight in prose:
>
> - `RESULT_TOO_LARGE` — §11 row 20 requires refusing rather than truncating
>   when truncation would mislead, and there was no code to refuse _with_.
> - `PATH_OUTSIDE_PROJECT` — §16 Q5's confinement needs a code whose remediation
>   is "use a different path", not "retry".
> - `INVALID_ARGUMENT` — a schema checks shape, not validity. A deploy id that is
>   not a deploy id, a `modifiedSince` that is not ISO-8601, and two mutually
>   exclusive arguments both supplied are all well-typed and all wrong, and §11's
>   "name both the failure and the fix" needs somewhere to say so.
> - `NOT_FOUND` — distinct from `ORG_NOT_FOUND`, which is about the org itself.
>   The remediation for one is "check `targetOrg`" and for the other "check the
>   name"; collapsing them would have made both worse.

Every error surfaces to the model as text containing `code`, `message`, and
`remediation` — MCP clients show this to the model, so remediation text is part of the
API surface and is written for a model to act on, not for a human to read and sigh at.

---

## 5. Auth and org resolution

We read the CLI auth store. We never write it.

```
resolveOrg(alias?: string) -> Connection
  1. alias ?? ConfigAggregator.getPropertyValue('target-org')
  2. if still undefined  -> list authenticated orgs via AuthInfo.listAllAuthorizations()
       - zero orgs   -> throw NO_ORGS_AUTHENTICATED,
                        remediation: "sf org login web --alias <alias>"
       - one org     -> use it, and say so in meta (do not silently guess among many)
       - many orgs   -> throw ORG_NOT_FOUND listing the aliases,
                        remediation: "sf config set target-org <alias>  (or pass targetOrg)"
  3. StateAggregator.getInstance().aliases.getUsername(alias) -> username
  4. AuthInfo.create({ username }) -> Connection.create({ authInfo })
  5. connection.setApiVersion(config.apiVersion ?? org max)
```

- Multiple orgs per session: `OrgProvider` keeps a `Map<username, Connection>` created
  lazily. The map lives on the provider instance (injected), not in module scope.
- Token refresh is `@salesforce/core`'s job. A refresh failure surfaces as
  `UPSTREAM_ERROR` with remediation `sf org login web --alias <alias>` — never a
  stack trace.
- **Fallback rule:** we never fall back from an explicitly-passed `targetOrg` to the
  default org. A typo'd alias is an error, not a silent redirect to production.

---

## 6. Transports and packaging

| Front door            | Command                                  | Notes                                    |
| --------------------- | ---------------------------------------- | ---------------------------------------- |
| stdio (primary)       | `npx @<scope>/sf-mcp`                    | default; what goes in client configs     |
| streamable HTTP + SSE | `npx @<scope>/sf-mcp --http --port 3000` | binds `127.0.0.1` by default             |
| Salesforce CLI plugin | `sf mcp start [--http]`                  | `@salesforce/sf-plugins-core` v13, sf v2 |

HTTP specifics:

- Streamable HTTP is the primary HTTP mode; SSE is registered as a fallback for older
  clients. Session id per MCP spec, sessions expire after 30 min idle.
- Binds loopback unless `--host` is passed. Passing a non-loopback host without
  `--allow-remote` is refused with a message explaining that this server holds an
  authenticated Salesforce session and must not be exposed on a network interface.
  `--port 0` asks the operating system for a free port, and the server prints the one it
  was given.
- **Origin and Host are validated on every request, loopback included** (added in
  milestone 7; §6 as first written covered only the bind). A local MCP server is not
  attacked over the network — it is attacked through the browser. Any page the user
  visits can issue a cross-origin `POST http://127.0.0.1:3000/mcp`, and if the server
  answers, that page is talking to the user's org; a firewall cannot help, because the
  request comes from inside the machine. So a request is served only when its `Origin` is
  absent (every native MCP client) or loopback, **and** its `Host` is loopback.
  `--allow-remote` relaxes both, and nothing else.
- No auth layer of our own. Documented plainly in README limitations: HTTP mode is for
  local clients; put it behind your own proxy if you need more.

Client config, the whole thing:

```json
{ "mcpServers": { "salesforce": { "command": "npx", "args": ["-y", "@<scope>/sf-mcp"] } } }
```

---

## 7. Context discipline

This is the part that decides whether the server is usable. The rule:

> **No tool response may exceed its token budget. Ever. There is no code path that
> serializes an unbounded collection.**

### 7.1 Budget

- Default budget: **6,000 tokens** per tool result (`--max-response-tokens`, range
  1,000–50,000).
- Estimator: `ceil(utf8Bytes / 3.4)` for JSON payloads. Deliberately pessimistic —
  measured against a corpus of real describe/query JSON in `test/bench`, and the
  measured ratio will be recorded in the README (no numbers stated until measured).
  **The bytes are the bytes of the serialized response**, not of that response
  re-encoded as a JSON string; the two differ by roughly a tenth, because a JSON
  payload is about a tenth quotes, and using the wrong one made the final fit-proof
  stricter than the writer's own accounting and fired the drop path on pages that
  genuinely fitted (found in milestone 6).
- Enforcement is **structural, not a post-hoc string trim**: builders emit items one at
  a time into a `BudgetedWriter` that refuses the item that would breach the cap and
  records it as withheld. We never produce a syntactically broken JSON payload by
  slicing a string.
- If a _single_ item cannot fit (e.g. one 40 KB Apex body), we return the item's
  metadata plus a byte-range note and a `cursor` to fetch the next chunk. We never
  return a silently half-copied file.

### 7.2 Cursors

Opaque, self-describing, stateless (so HTTP mode needs no server-side store):

```
cursor = base64url(json({
  v: 1,
  k: 'soql' | 'metadata' | 'fields' | 'blob',
  o: <sha256(orgId18).slice(0,16)>,   // binds the cursor to one org
  s: <kind-specific state>,           // SOQL: {nextRecordsUrl, skipInBatch, …}; metadata: type+index; blob: byteOffset
  h: <sha256 of the originating request's normalized params>,
  t: <issued epoch ms>
}))
```

Validation on resume: version match, org match (`CURSOR_ORG_MISMATCH` otherwise — a
cursor from sandbox must never silently page against production), param hash match,
and age < 15 min. Any failure is `CURSOR_INVALID` with remediation "re-run the original
query". Cursors are not secrets and contain no credentials; `nextRecordsUrl` is a path
on the org's own domain and is useless without the session.

**Why `nextRecordsUrl` and not `OFFSET`:** SOQL `OFFSET` is capped at 2,000 rows, so an
offset-based pager structurally cannot walk a 50k-row result. `queryMore` has no such
cap and is also cheaper for the org.

### 7.3 The 50k-row case, concretely

`soql_query` on a query matching 50,000 rows, budget 6,000 tokens:

```json
{
  "data": {
    "records": [
      /* ~120 rows, whatever fits */
    ]
  },
  "meta": {
    "truncation": {
      "returned": 120,
      "withheld": 49880,
      "reason": "token-budget",
      "cursor": "eyJ2IjoxLCJrIjoic29xbCIsIm8iOiI5Zj...",
      "hint": "49880 of 50000 rows were withheld to stay within the response budget. Pass this cursor as `cursor` to fetch the next page, or narrow the query with a WHERE clause / fewer SELECT fields — narrowing is usually the better answer."
    }
  }
}
```

`totalSize` comes free from the REST query response, so `withheld` is exact here.

> **Correction (milestone 3).** The cursor state described above — a bare
> `nextRecordsUrl` — **cannot express where a page actually stopped**, and using
> it loses rows silently.
>
> A REST query returns up to 2,000 rows per batch and hands back a
> `nextRecordsUrl` for the batch _after_ the one you are reading. If the token
> budget stops a page 120 rows into a 2,000-row batch, resuming from that
> locator skips the remaining 1,880 — and nothing in the response looks wrong,
> because `totalSize` still reads 50,000.
>
> So `SoqlCursorState` records the locator that **produced** the batch we
> stopped inside (`null` for the first batch, which has no locator) plus
> `skipInBatch`, and resuming re-fetches that batch and skips forward. One extra
> API call on resume, and every row is returned exactly once.
>
> `OFFSET` is not an alternative: SOQL caps it at 2,000 rows, so an offset-based
> pager structurally cannot walk a 50,000-row result.
>
> The invariant is a test, not an argument: `soql_query` walks a 6,000-row chain
> across batch boundaries and asserts every id comes back exactly once.

> **Correction (milestone 4).** "For Metadata API listings there is no total, so
> `withheld: 'unknown'`" was written here and is too pessimistic. `list_metadata`
> takes a **bounded** `types[]`, fetches and memoises the listing for each type,
> and pages in memory — so it knows the matched total exactly and reports an
> exact `withheld`. `'unknown'` remains in the type and remains the honest answer
> where a total genuinely is not available; it is not the blanket rule for
> metadata that this paragraph claimed.

### 7.4 The 900-field describe case

Default (`verbose: false`) returns a **shape**, not a schema dump:

1. Object-level facts: label, custom?, createable/updateable/deletable, record type count,
   child relationship count, `fieldCount`.
2. `fieldsByType`: `{ "Text": 310, "Picklist": 120, "Lookup": 44, ... }` — one line that
   tells the model the object's character.
3. A **ranked** field list, budget-bounded, in this priority order:
   1. Id, the Name field, external-id fields, unique fields
   2. required fields (`nillable === false && !defaultedOnCreate && createable`)
   3. relationship fields (`type === 'reference'`, with `referenceTo`)
   4. remaining custom fields (`__c`), alphabetical
   5. remaining standard fields, alphabetical
   6. audit/system fields (`CreatedBy*`, `LastModified*`, `SystemModstamp`, …) — **last**,
      and dropped first under pressure because a model almost never needs them.
4. Per field we emit `{name, label, type, required?, unique?, externalId?, referenceTo?, picklistValueCount}` —
   **never** the full picklist value array by default. Picklists are fetched on demand via
   `describe_object({ object, fieldFilter: 'Status__c', verbose: true })`.

`verbose: true` returns full field records, still paginated with a `fields` cursor.
`fieldFilter` (substring or glob) is the escape hatch that makes verbose usable —
in practice a model wants 3 fields of the 900, and should be nudged to ask for those.

### 7.5 Scale assumptions and complexity

| Operation                             | Approach                                                                                         | Complexity                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `list_metadata` across 10k components | `listMetadata` batched 3 queries/call, bounded concurrency 4, per-(org,type) memo with 5-min TTL | O(n) requests / O(1) memory per page |
| `list_apex_classes` on 5k classes     | Tooling API SOQL, paged, `ORDER BY Name`, cursor via `nextRecordsUrl`                            | O(page)                              |
| `diff_orgs`                           | build `Map<"type:fullName", lastModifiedDate>` per org, single pass over the union of keys       | **O(n)**, never O(n²)                |
| `describe_object`                     | single describe + O(f log f) ranking sort                                                        | O(f log f)                           |

No code path may iterate components inside a loop over components. This is a review
gate, not a suggestion.

---

## 8. Safety model

### 8.1 Tiers

| Tier                                   | Tools                                                                                                                                                      | Gate                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **0 — read**                           | `describe_object`, `soql_query`, `list_metadata`, `retrieve_metadata`, `diff_orgs`, `get_deploy_status`, `list_apex_classes`, `explain_flow`, `org_limits` | always available                                                                     |
| **1 — side-effecting, non-persisting** | `deploy_validate` (check-only), `run_apex_tests`                                                                                                           | `--allow-write`                                                                      |
| **2 — mutating**                       | (none in v1; see §9.4)                                                                                                                                     | `--allow-write` + two-phase confirm; `--allow-production-write` if org is production |

**Why `deploy_validate` and `run_apex_tests` are Tier 1 rather than Tier 0**, since
neither persists data: a check-only deploy takes an **org-wide deploy lock** and can
block a colleague's real deployment; a test run **enqueues async Apex** and consumes
daily async limits. An agent should not be able to do either to someone's org by
default. This is a deliberate, defensible line and it is documented in the README.

Tools above the enabled tier are **not registered at all** — they do not appear in
`tools/list`. Two reasons: an unavailable tool in the list is wasted context in every
single request, and a model that cannot see a tool cannot try to talk its way into it.
The reason they are missing is stated in the server `instructions` (§9.5), so the model
can tell the user _"restart the server with `--allow-write`"_ instead of guessing.

### 8.2 Production detection

```sql
SELECT Id, IsSandbox, TrialExpirationDate, OrganizationType, InstanceName FROM Organization LIMIT 1
```

`isProduction = !IsSandbox && TrialExpirationDate === null`.
(A Developer Edition / trial org has `IsSandbox = false` but a non-null
`TrialExpirationDate`; treating it as production would make scratch orgs unusable.)

Resolved once per org per process, cached for the process lifetime.

> **Fallback rule (conservative, logged, not configurable):** if the `Organization`
> query fails for any reason — permissions, API limit, network — we set
> `isProduction = true` and `assumedProduction = true`, and every Tier 1/2 tool then
> behaves as though the org were production. We fail closed. The `assumedProduction`
> flag is surfaced in `meta` so the model can explain _why_ it is being cautious.

### 8.3 SOQL safety

Four independent layers; each alone would be insufficient.

1. **Bind variables only.** The tool schema takes `soql: string` plus
   `binds: Record<string, string|number|boolean|null|Array<...>>`. Placeholders are
   `:name`. Any `:name` in the query without a matching bind, or any bind without a
   matching placeholder, is `SOQL_REJECTED` — no partial substitution. Values are typed
   and serialized by us (quoting, escaping, date literals); user strings never reach the
   query text through concatenation.
2. **Lexer-level guard.** A hand-written SOQL lexer tokenizes the query while correctly
   handling `'single-quoted literals with \' escapes'` and comments, then a whitelist
   validator requires: exactly one statement, first token `SELECT`, balanced parens, and
   **no** occurrence _outside string literals_ of `INSERT UPDATE DELETE UPSERT MERGE
UNDELETE FOR UPDATE FOR VIEW FOR REFERENCE`. Rejecting on the raw string would
   false-positive on `WHERE Name = 'Update the contract'`; rejecting on tokens does not.
   (See §12 for why this is hand-written and not a dependency.)
3. **Hard row cap.** `maxRows` defaults to 200, hard ceiling 2,000 per page regardless
   of what the caller asks for, and the token budget usually bites first anyway.
4. **Transport.** Read tools issue `GET /query` only. The REST query resource cannot
   perform DML. Layers 1–3 exist so we reject clearly and early rather than relying on
   the org to say no.

`FOR UPDATE` is rejected specifically because it takes row locks that persist for the
transaction and can block real users.

### 8.4 Anonymous Apex

Shipped as `execute_anonymous_apex`, Tier 2, behind `--allow-write --allow-mutating` (Q1,
decided 2026-09-12; §9.4 records the earlier position). It never runs against a production
org without `--allow-production-write`, and its `ChangePlan` includes the full body it
will execute — because there is no static analysis of anonymous Apex that is honest
enough to summarize it. The plan shows the code; the human approves the code. The body is
capped at 10,000 characters so the plan can contain it; the debug log is returned only on
request, as a tail, within the budget. Validated against a real org:
`docs/ORG-VALIDATION.md`.

### 8.5 Two-phase confirmation

Every Tier 2 tool takes `confirmationToken?: string`.

- **Called without it:** the tool computes the change plan **without executing anything**
  (for a deploy: an SDR `ComponentSet` diff against the org's current component list) and
  returns a `ChangePlan` with `confirmationToken = sha256(canonicalJson(plan minus token)
  - orgId18 + processNonce)`and a 5-minute expiry.`isError: false` — this is a
    successful call that happens to have done nothing.
- **Called with it:** we recompute the plan from the current arguments, recompute the
  hash, and require an exact match. Mismatch → `CONFIRMATION_MISMATCH` ("the plan changed
  since you previewed it; re-run without a token to see the new plan"). Expired →
  `CONFIRMATION_EXPIRED`. This is what stops a model from previewing a one-class deploy
  and then executing a fifty-class one with the same token.
- `processNonce` is random per process, so tokens never survive a restart.
- **A token is presented at most once** (added with the Tier 2 tools). A per-server
  `ConfirmationRegistry` records each issued token with the org it was issued for and its
  expiry, and consumes it on presentation — before the hash is compared, so a refused
  confirmation also spends the token. The registry is why expiry can be enforced at all:
  the recomputed plan's `expiresAt` is always five minutes away, and the token carries no
  issue time. It is also what lets a cross-org attempt name both orgs. See §17.

---

## 9. Tools

### 9.1 Why the descriptions are a first-class artifact

A tool description is the **only** thing the model sees at decision time. It is not
documentation; it is the API. Descriptions are therefore written to a fixed structure,
reviewed like code, and frozen in `docs/TOOL_DESCRIPTIONS.md` with a test asserting each
one satisfies its checklist:

1. **First line = the decision boundary.** What this tool is for _and what to use
   instead_. Most tool misuse is a model reaching for the wrong tool, not filling a
   parameter wrong. `soql_query` opens with "Query **records (data)**. For schema use
   `describe_object`; for Apex/Flow/metadata use `list_metadata`." — because "query
   Salesforce" is exactly the ambiguity that sends models to the wrong tool.
2. **State the cost.** "Consumes one API call per page" / "takes an org-wide deploy
   lock". Models are good at respecting stated costs and cannot infer them.
3. **State the bound up front.** "Returns at most one budget-bounded page; the response
   tells you how many rows were withheld and gives you a cursor." A model that knows the
   result is bounded writes a narrower query; a model that doesn't asks for `SELECT *`
   equivalents and then apologizes.
4. **Push the cheaper path.** Every truncating tool's description names the narrowing
   parameter (`WHERE`, `fieldFilter`, `type`) _before_ it names the cursor. Paging
   through 50k rows to answer "how many accounts are in California" is the failure mode;
   the description should make the aggregate query the obvious move.
5. **Name the failure and the fix.** "If no org is authenticated this returns
   NO_ORGS_AUTHENTICATED; tell the user to run `sf org login web`." A model that has read
   this gives the user a command instead of retrying five times.
6. **No marketing, no hedging, no restating the JSON schema in prose.** The schema is
   already machine-readable; prose that duplicates it is pure context tax.

Parameter descriptions follow the same rules and always state the default and the
ceiling, because a model that knows `maxRows` is capped at 2,000 will not ask for
50,000 and then reason about why it didn't get it.

### 9.2 Catalog

All schemas are zod. All tools accept `targetOrg?: string`. All list/query tools accept
`cursor?: string`. All return `Envelope<T>`.

| Tool                | Tier | Key inputs                                                           | Bound                                        |
| ------------------- | ---- | -------------------------------------------------------------------- | -------------------------------------------- |
| `describe_object`   | 0    | `object`, `verbose?`, `fieldFilter?`                                 | ranked shape (§7.4)                          |
| `soql_query`        | 0    | `soql`, `binds?`, `maxRows?`                                         | 200 rows default / 2,000 hard / token budget |
| `list_metadata`     | 0    | `types[]`, `namePattern?`, `modifiedSince?`                          | budget-bounded page + cursor                 |
| `retrieve_metadata` | 0    | `components[]`, `asFiles?`                                           | per-component byte cap + blob cursor         |
| `diff_orgs`         | 0    | `sourceOrg`, `targetOrg`, `types[]`, `mode: 'presence'\|'content'`   | O(n); content mode capped at 200 components  |
| `list_apex_classes` | 0    | `namePattern?`, `includeBodyStats?`, `modifiedSince?`                | paged, name+size only by default             |
| `explain_flow`      | 0    | `flowName` or `xml`, `maxSteps?`                                     | ordered steps, capped                        |
| `org_limits`        | 0    | `filter?`                                                            | small by construction                        |
| `get_deploy_status` | 0    | `deployId`, `includeFailuresOnly?`                                   | failures first, capped                       |
| `deploy_validate`   | 1    | `sourcePath`, `components[]?` (filter), `testLevel`, `wait?`         | returns `deployId` immediately               |
| `run_apex_tests`    | 1    | `classNames[]?`, `suiteNames[]?`, `testLevel`, `testRunId?`, `wait?` | returns `testRunId`; results paged           |

Notes on individual tools:

- **`retrieve_metadata`** returns _content_, which is the single biggest context risk in
  the server. Default `asFiles: true` writes to a temp dir and returns paths + a summary;
  `asFiles: false` inlines content and is aggressively capped per component with blob
  cursors. The description says which to use and why.
- **`diff_orgs`** defaults to `mode: 'presence'` (exists / missing / different
  `lastModifiedDate`) because that is O(n) and answers most questions. `mode: 'content'`
  retrieves and hashes and is capped; asking for content diff over 10k components is
  refused with a message telling you to filter by type, not silently truncated into a
  misleading answer.
- **`get_deploy_status`** puts _failures_ first and successes behind a count. A failed
  deploy with 4,000 successes and 3 errors must not spend its budget on the successes.
- **`deploy_validate` / `run_apex_tests`** never block on completion. They return an id
  and the model polls `get_deploy_status`. Polling inside the tool would either time out
  the MCP client or hold the connection for 20 minutes. Server-side polling of long
  Metadata API operations (with exponential backoff, 1s → 30s cap) exists only behind an
  explicit `wait` parameter with a hard 120s ceiling, and streams progress notifications.
  Waiting the full 120 seconds costs eight status calls, not 120.

> **Correction (milestone 6).** Two of the inputs listed in the table above are
> not buildable as written, and the table has been corrected.
>
> **`deploy_validate`: `sourcePath` _or_ `components[]`.** A Metadata API deploy
> needs _source_ to deploy, and a bare list of component names is not source —
> there would be nothing to send. What `components[]` can usefully mean here is a
> **filter**: resolve the components under `sourcePath` and validate only the ones
> named. So `sourcePath` is required and `components[]` is optional and narrows
> it. `sourcePath` goes through `resolveInsideProject` (Q5) before anything
> reaches the org.
>
> **`run_apex_tests`: `synchronous?`.** A synchronous Tooling test run holds the
> HTTP request open for the whole run, which is exactly what the paragraph
> immediately above forbids, and its timeout belongs to the org rather than to
> us. `wait` gives a caller the same "results in one call" affordance with a
> bound this server controls, a documented fallback, and no held connection —
> so `synchronous` is not offered.
>
> In its place `run_apex_tests` gains **`testRunId`**, which reads an existing run
> and **enqueues nothing**. That is what makes paging safe here: a second page
> must never be a second test run. `deploy_validate` has no cursor for the same
> reason inverted — calling it again _is_ how you start another validation, so
> its truncation hint points at `get_deploy_status`, which is Tier 0, pages
> properly, and costs one API call.

### 9.3 `explain_flow` — parsing rules

Flow XML → `fast-xml-parser` → node map → ordered walk from `<start>`.

- Node kinds handled: `recordLookups`, `recordCreates`, `recordUpdates`, `recordDeletes`,
  `decisions` (+ `rules`/`conditions`), `assignments`, `loops`, `screens`, `subflows`,
  `actionCalls`, `waits`, `orchestratedStages`.
- Output is a numbered list: `1. [Decision] "Is Amount > 10000?" → yes: step 2, default: step 7`.
- **Loops** are emitted once with an explicit "loops back to step N" marker. We never
  unroll; unrolling is how a flow explainer produces a 50,000-line answer.
- **Fallback rule:** an unrecognized element type is **emitted, not dropped**, as
  `[Unknown: <elementName>] "<label>"` with its `connector` target. Dropping a node from
  a control-flow explanation is a correctness bug, not a cosmetic one — a reader would
  conclude the flow does something it doesn't.
- **Fallback rule:** malformed XML → `METADATA_UNPARSEABLE` naming the Flow and the
  parser's position. We do not return a partial step list, because a partial control-flow
  listing is worse than no listing.

### 9.4 Gap between the stated safety model and the v1 tool list — closed

As first written: the requirements describe gating for "deploy, DML, anonymous Apex", but
the required tool list contained **no** tool that performs any of the three, so the plan
was to ship the Tier 2 machinery (§8.5) built and unit-tested with **zero Tier 2 tools
registered**, and decide later (Q1).

Decided 2026-09-12: the two Tier 2 tools ship — `execute_anonymous_apex` and
`dml_records` — behind a second flag, `--allow-mutating`, which requires `--allow-write`
and registers nothing on its own. Completing them exposed a defect in the gate that could
not be seen while nothing called it (§17), which is the argument for shipping them: a write
path nobody reaches is a write path nobody has tested. Both were driven against a real org
before this decision was recorded (`docs/ORG-VALIDATION.md`).

### 9.5 Server `instructions`

MCP lets the server send an `instructions` string at initialize. Ours is short and states
exactly three things: which org is the default and whether it is production; which tiers
are enabled and the flag needed to enable the rest; and the one-line context rule ("every
list is a bounded page — narrow your filter before you page"). Roughly 120 tokens, paid
once per session. This is what lets the model say _"write tools are off; restart with
`--allow-write`"_ instead of hallucinating a tool that isn't there.

---

## 10. Resources

| URI                    | Content                                                                                        | Cache     |
| ---------------------- | ---------------------------------------------------------------------------------------------- | --------- |
| `org://limits`         | same payload as `org_limits`                                                                   | 60s TTL   |
| `org://deploy-history` | last 20 deployments (id, status, start, componentCount, testLevel) via Tooling `DeployRequest` | 60s TTL   |
| `org://coverage`       | org-wide Apex coverage % + per-class table, budget-bounded, sorted **ascending** (worst first) | 5 min TTL |

`org://coverage` sorts worst-first because a truncated coverage list is only useful if
what survives truncation is what you need to act on.

Resources are read-only and Tier 0. Multi-org clients get `org://{alias}/limits` via a
resource template listing one entry per authenticated alias.

---

## 11. Failure modes and fallback rules

The table is the contract. Every row gets a test.

| #   | Failure                                            | Detection                       | Behavior                                                                         | Safe?          |
| --- | -------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------- | -------------- |
| 1   | No orgs authenticated                              | empty `listAllAuthorizations()` | `NO_ORGS_AUTHENTICATED` + exact `sf org login web --alias <alias>`               | ✅             |
| 2   | Alias not found                                    | StateAggregator miss            | `ORG_NOT_FOUND` listing known aliases. **Never** falls back to default           | ✅             |
| 3   | Many orgs, no default                              | >1 auth, no `target-org`        | error listing aliases; never picks one                                           | ✅             |
| 4   | Refresh token expired                              | `@salesforce/core` throws       | `UPSTREAM_ERROR` + re-login command                                              | ✅             |
| 5   | `Organization` query fails                         | any throw                       | **assume production**, `assumedProduction: true`, gate Tier 1/2                  | ✅ fail-closed |
| 6   | Result exceeds budget                              | `BudgetedWriter`                | bounded page + exact/`unknown` withheld count + cursor                           | ✅             |
| 7   | Single item exceeds budget                         | item size > cap                 | metadata + byte-range + blob cursor; never a half file                           | ✅             |
| 8   | Cursor from another org                            | org hash mismatch               | `CURSOR_ORG_MISMATCH`                                                            | ✅ critical    |
| 9   | Cursor stale (>15 min)                             | timestamp                       | `CURSOR_INVALID` + "re-run the query"                                            | ✅             |
| 10  | SOQL contains DML token                            | lexer guard                     | `SOQL_REJECTED` naming the token and its position                                | ✅             |
| 11  | Bind/placeholder mismatch                          | pre-flight                      | `SOQL_REJECTED`; no partial substitution                                         | ✅             |
| 12  | API limit ≥95% consumed                            | `limits()` before Tier 1 calls  | refuse Tier 1 with `API_LIMIT_EXHAUSTED` + current usage; Tier 0 warns in `meta` | ✅             |
| 12a | `/limits` itself unreadable                        | the call throws                 | **proceed**, and report the org's reason in the response as `apiBudgetUnknown`   | ✅ see below   |
| 13  | Metadata API rate limit (`REQUEST_LIMIT_EXCEEDED`) | error code                      | backoff 1s→30s, max 4 retries, then surface with remaining-limit numbers         | ✅             |
| 14  | Deploy poll exceeds `wait`                         | timer                           | return `deployId` + "still running, poll `get_deploy_status`" — **not** an error | ✅             |
| 15  | Flow XML malformed                                 | parser throw                    | `METADATA_UNPARSEABLE`; **no partial step list**                                 | ✅             |
| 16  | Unknown Flow element                               | not in handler map              | emit `[Unknown: type]` with label + connector; **never drop**                    | ✅             |
| 17  | Write tool without `--allow-write`                 | tier check                      | tool absent from `tools/list`; `instructions` explains the flag                  | ✅             |
| 18  | Tier 2 against production                          | `isProduction`                  | `PRODUCTION_WRITE_NOT_ALLOWED` naming the org and alias                          | ✅             |
| 19  | Confirmation token reused after args change        | hash mismatch                   | `CONFIRMATION_MISMATCH`                                                          | ✅             |
| 20  | `diff_orgs` content mode over cap                  | component count                 | refuse with "filter by `types`" — **never** a truncated diff                     | ✅             |
| 21  | Non-source-tracked org                             | no tracking                     | all tools work; tracking-dependent shortcuts simply aren't used                  | ✅             |
| 22  | Telemetry endpoint down                            | fetch fail                      | swallowed _silently and only here_, 2s timeout, never affects the tool result    | ✅             |

**Row 12a (added in milestone 6).** Row 12 as first written did not say what happens
when the `/limits` call it depends on _fails_. `/limits` needs "View Setup and
Configuration", which a restricted integration user — exactly the kind of user an admin
gives an agent — may not have. Failing closed there would make every Tier 1 tool
unusable for the most careful configuration, in exchange for a control the org enforces
itself regardless: this gate is an early, legible refusal, not the actual limit. So the
call proceeds and the reason travels back in the response, which is reporting rather
than swallowing.

Row 22 is the one deliberate exception to "never swallow an error" and it is narrowly
scoped to the telemetry fire-and-forget path, with a comment saying so. Progress
notifications (§9.2) are a second, equally narrow one, added in milestone 6: a progress
notification is advisory, a transport that cannot carry it cannot carry the tool result
either, and an unhandled rejection there would take the process down. The reporter
latches off after one failure rather than retrying into a dead transport.

Row 20 states the general principle: **when truncation would produce a misleading answer
rather than an incomplete one, refuse instead of truncating.** A truncated diff reads as
"these are the differences" and is a correctness failure. A truncated row list reads as
"here are 120 of 50,000" and is fine.

---

## 12. Dependencies

Weekly downloads measured from the npm registry on **2026-09-06**.

| Package                              | Version | Weekly dl | Why                                                                                                                                                                              |
| ------------------------------------ | ------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelcontextprotocol/sdk`          | 1.30.0  | 47.9M     | the protocol                                                                                                                                                                     |
| `@salesforce/core`                   | 9.1.10  | 739k      | auth store + Connection. **Below 1M** — justified: it _is_ the Salesforce CLI auth store; there is no alternative, and reimplementing it is exactly what the requirements forbid |
| `@salesforce/sf-plugins-core`        | 13.0.4  | 824k      | `sf mcp start`. **Below 1M** — justified: required by the sf v2 plugin contract                                                                                                  |
| `@salesforce/source-deploy-retrieve` | 13.3.1  | 447k      | ComponentSet / deploy / retrieve. **Below 1M** — justified: it is what `sf project deploy` itself uses; hand-rolling package.xml + zip assembly would be a correctness liability |
| `@salesforce/apex-node`              | 9.0.9   | 418k      | test run + coverage. **Below 1M** — justified as above; **candidate for removal** if the raw Tooling API turns out to be enough (Q3)                                             |
| `zod`                                | 4.5.4   | 246.7M    | tool schemas                                                                                                                                                                     |
| `fast-xml-parser`                    | 5.11.1  | 57.8M     | Flow XML                                                                                                                                                                         |

Runtime deps: 7. Node ≥ 22.19 — set by undici 8, which `@jsforce/jsforce-node` depends on and
`@salesforce/core` brings with it; the design first said ≥ 20, and the first CI run of the
built server on 20.11 disproved it (§17). A direct `jsforce` dependency was declared until
2026-09-19 and never imported by anything here (§17).
Dev: `vitest` 5.0.0 (92.7M), `typescript`, `eslint` + `@typescript-eslint`, `prettier`,
`tsup`. All dev deps pinned exactly.

**Rejected: `soql-parser-js`** (5.0.2, **7,036** weekly downloads). Below the bar by two
orders of magnitude, and a full SOQL parser is far more surface than we need — we need to
_reject_, not to _understand_. A ~200-line hand-written lexer + whitelist validator (§8.3)
is auditable in one sitting, has no upgrade risk, and is the safer dependency choice for
code whose job is refusing dangerous input. It is covered by an adversarial test corpus
(comment-hidden DML, `'literal with UPDATE'`, unicode escapes, nested subqueries,
statement-splitting attempts).

---

## 13. Telemetry

Off unless explicitly enabled: `--telemetry` or `SF_MCP_TELEMETRY=1`. Never prompted for,
never on by default, never enabled when `CI` is set.

**Sent:** `installId` (random UUIDv4 in `~/.sf-mcp/install.json`, created only after
opt-in), sf-mcp version, node major, OS platform, `toolName`, outcome (`ok` | `error`),
error _code_ (from the closed enum in §4.1), duration bucket (`<1s|<5s|<30s|30s+`),
`truncated: boolean`, and `orgHash = sha256(orgId18 + installId).slice(0,16)`.

Salting the org hash with the install id means the same org produces **different** hashes
on different installs, so we can count "how many distinct orgs does this install touch"
without ever being able to correlate an org across users — which is the honest version of
what "hash org IDs one-way" is supposed to buy.

**Never sent:** SOQL text, bind values, object/field/class/flow names, record data,
metadata content, org ids, usernames, instance URLs, aliases, file paths, error messages,
stack traces. Enforced by construction — the event type is a closed struct of primitives,
there is no free-text field, and a test asserts the serialized event matches a strict
allowlist schema.

Batched every 60s, 2s timeout, fire-and-forget, never blocks or fails a tool call.
`--telemetry-print` dumps exactly what would be sent so anyone can verify the above
rather than trust it. Documented in README §Telemetry with the full field list.

_(The kickoff prompt was truncated mid-sentence at "Hash org IDs one-way so distinct" —
confirm this matches your intent, Q4.)_

---

## 14. Testing

- **vitest**, `strict: true`, coverage floor 85% enforced in CI (a floor, not the goal).
- **No test touches the network or a live org.** `OrgProvider` is the only seam; the fake
  replays fixtures.
- **Fixtures** (sanitized, checked in): a 900-field `Account` describe, a 10k-component
  `listMetadata` response set, a 50k-`totalSize` query response with `nextRecordsUrl`
  chains, a failed deploy with 4,000 successes + 3 errors, four real Flow XMLs (screen,
  record-triggered, loop-heavy, one with an element type we deliberately don't handle),
  a malformed Flow.
- **Integration tests** (fixture-driven, per module): full MCP handshake over an in-memory
  transport, `tools/list` tier filtering, an end-to-end paging walk that asserts the
  50k-row cursor chain terminates and returns every row exactly once.
- **Adversarial corpus** for the SOQL guard, run as a table test.
- **Property test**: for random result sets and random budgets, the serialized response
  is valid JSON and never exceeds the budget. This is the invariant the whole design
  rests on, so it gets a property test, not an example test.
- **Bench** (`test/bench`, not in CI gating): describe-ranking on 900 fields, diff of
  10k×10k components, budget enforcement throughput. README benchmark numbers will be
  whatever these actually measure on stated hardware. No number goes in the README before
  it is measured.

---

## 15. Milestones

Each is a reviewable increment ending in a conventional commit and a green CI run.
Milestones 1–8 are complete; 9 is the README.

1. `chore: scaffold` — TS strict, vitest, eslint, tsup, GH Actions (lint+test+build), MIT
   LICENSE, CONTRIBUTING, semantic-release.
2. `feat: org resolution` — `OrgProvider`, alias resolution, production detection, error
   catalog + remediations. Tests for failure rows 1–5.
3. `feat: context budget` — `BudgetedWriter`, cursors, property test. Rows 6–9.
4. `feat: read tools` — the nine Tier 0 tools + resources. Rows 10–11, 15–16, 20–21.
5. `feat: safety tiers` — flags, tier filtering, `instructions`, two-phase confirm
   machinery. Rows 17–19.
6. `feat: tier 1 tools` — `deploy_validate`, `run_apex_tests`, backoff/polling. Rows 12–14.
7. `feat: transports` — stdio + streamable HTTP/SSE + `sf mcp start`.
8. `feat: telemetry` — opt-in, `--telemetry-print`. Row 22.
9. `docs: readme` — all 8 required sections, with measured benchmark numbers.

---

## 16. Open questions — I need your call before implementing

**Q1. ANSWERED 2026-09-12 — ship both Tier 2 tools.** `execute_anonymous_apex` and
`dml_records` register under `--allow-write --allow-mutating`. See §9.4 for the reasoning
and §17 for the gate defect that completing them found.

**Q2. ANSWERED 2026-09-12 — `sf-mcp-server`, unscoped, same package.** The name `sf-mcp`
belongs to another project on npm (`sf-mcp@1.3.2`, a wrapper around the `sf` CLI). The
`@muraliseelam` scope is not available to this npm login (`npm org ls muraliseelam` → 403).
`npm view sf-mcp-server` returned E404 on 2026-09-11. The binary was `sf-mcp` through 0.1.2;
0.1.3 replaced it with a single bin named after the package, `sf-mcp-server`, which is a
breaking change recorded in the changelog. The `sf` plugin ships from the same package. 0.1.0
was published on 2026-09-12 and 0.1.3 on 2026-09-19.

**Q3. ANSWERED 2026-09-12 — keep `@salesforce/apex-node`.** `execute_anonymous_apex` uses
its `ExecuteService`, which is the SOAP call that returns the debug log; the Tooling REST
endpoint does not. `run_apex_tests` still uses the raw Tooling API. So the dependency is
now used, and the question is closed.

**Q4 (small).** Telemetry: the kickoff prompt was cut off mid-sentence. §13 is my
reading of it — and there is no endpoint yet. Ship §13 with the endpoint configurable and
unset (so it is provably inert), or leave telemetry out of v1 entirely?

**Q5 (small). ANSWERED AND IMPLEMENTED — milestone 4.** `sourcePath`-based tools
(`deploy_validate`, `retrieve_metadata --asFiles`) touch the local filesystem.
Confine them to the client's CWD / an explicit `--project-dir`, or allow any
absolute path?

**Decided: confine to `--project-dir`, defaulting to CWD, and reject traversal
outside it.** The reasoning that settled it: this server runs with the user's own
filesystem rights, so an unconfined path argument grants a model read and write
access to everything the user has — a far larger grant than "let an agent look at
my Salesforce org", and one nobody asked for when they added an MCP server.

`resolveInsideProject` in `src/util/paths.ts` implements it. Two details that
matter and are easy to get wrong:

- The check is on the **resolved** path, not the input text. Rejecting inputs
  that merely contain `..` both misses `/etc/passwd` and rejects the legitimate
  `src/../src/classes`.
- Containment is tested with `path.relative`, not a string prefix. A prefix test
  says `/home/work-secrets` is inside `/home/work`; appending a separator fixes
  that one case and is still wrong for drive-relative paths on Windows.

An escaping path is `PATH_OUTSIDE_PROJECT` naming the root, raised **before**
anything reaches the org — so a bad path never starts a validation.

---

## 17. Corrections to this document

Four things in this document were wrong, were found while implementing it, and
are corrected inline above at the point where they were stated. They are
collected here so a reader who has this document open in a review does not have
to find them.

| §           | What it said                                                                                      | What is true                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| §7.2 / §7.3 | SOQL cursor state is a `nextRecordsUrl`                                                           | That cannot express mid-batch resume and silently loses rows; it stores the locator that produced the current batch plus `skipInBatch` |
| §4.1        | A closed error enum of 13 codes                                                                   | Four more are required by §11 and §16 Q5: `RESULT_TOO_LARGE`, `PATH_OUTSIDE_PROJECT`, `INVALID_ARGUMENT`, `NOT_FOUND`                  |
| §7.3        | Metadata listings always report `withheld: 'unknown'`                                             | With a bounded `types[]` the total is known exactly, and `list_metadata` reports it                                                    |
| §9.2        | `deploy_validate` takes `sourcePath` **or** `components[]`; `run_apex_tests` takes `synchronous?` | Neither is buildable as written — see the correction in §9.2                                                                           |

None of the four is a stylistic quibble: the first loses data, the second makes
required behaviour unrepresentable, the third makes an exact answer read as an
unknown one, and the fourth describes calls the APIs do not support.

Found later, while completing the Tier 2 tools and running against a real org:

| §    | What it said                                                                             | What is true                                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §8.5 | A confirmation expires after five minutes, checked against the plan's `expiresAt`        | The plan is recomputed at confirmation time, so its expiry was always five minutes away and the check could never fire; the token carries no issue time. A per-server ledger now enforces expiry, single use and the org binding                  |
| §8.5 | Nothing prevented presenting the same token twice                                        | The token is a pure function of the plan; the ledger consumes it on first presentation                                                                                                                                                            |
| §9.3 | A Flow's start is `<start><connector>`                                                   | Flows saved before that element existed, including every `sfdc_default_` flow Salesforce ships, name the first element in `<startElementReference>`                                                                                               |
| §9.3 | A connector to a lower-numbered step is a loop                                           | Only an edge to an ancestor on the traversal path is a loop; a join in a diamond is not                                                                                                                                                           |
| §12  | Node ≥ 20                                                                                | jsforce 3.10 → undici 8, whose `engines` is Node ≥ 22.19.0; the built server does not start on 20.11 (`markAsUncloneable is not a function`)                                                                                                      |
| §11  | Every org failure becomes `UPSTREAM_ERROR` with "check the org is reachable, then retry" | The org's own code says whether the fix is the argument (`INVALID_ARGUMENT`), the name (`NOT_FOUND`), the user's permissions or the session; `classifyOrgError` renders each                                                                      |
| §12  | `jsforce` is a runtime dependency, for the Metadata and Tooling APIs                     | Nothing ever imported it. The connection comes from `@salesforce/core`, which brings `@jsforce/jsforce-node`; the umbrella `jsforce` package was a separate copy that added 49 packages and 58 MB to every install, and was removed on 2026-09-19 |
| §9.2 | An Apex test run is enqueued with a comma-separated `classNames` string                  | The org never answers that form when a class does not exist. The same name as `tests: [{ className }]` is refused in 0.2 s, which is finding 11                                                                                                   |
