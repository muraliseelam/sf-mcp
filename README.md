# sf-mcp

An MCP server that exposes a Salesforce org to any MCP client, with **hard context bounds on
every response** and **zero credential handling of its own**.

> **Status: pre-release.** Milestones 1–8 of [`docs/DESIGN.md`](docs/DESIGN.md) §15 are
> complete — nine Tier 0 read tools, two Tier 1 tools, three resources, stdio and HTTP
> transports. The full README (all eight required sections, with measured benchmark numbers)
> lands in milestone 9. Nothing here is publishable yet.

## The problem

An LLM agent that wants to help with a Salesforce org today has three bad options: shell out
to the `sf` CLI and parse human-formatted output; hand the agent org credentials; or
hand-roll a wrapper per client. The first is fragile _and_ unbounded — `sf data query` on a
50,000-row object fills the agent's entire context window and ends the session. The second is
unacceptable in any org that matters.

## What exists today

```bash
npm install
npm run check          # lint + format + typecheck + test + build
node dist/bin/sf-mcp.js --help
```

Working:

- **Nine read tools** — `soql_query`, `describe_object`, `list_metadata`,
  `retrieve_metadata`, `diff_orgs`, `list_apex_classes`, `explain_flow`, `org_limits` and
  `get_deploy_status`. Every one of them returns through a single runtime that proves the
  serialized response fits the budget before it is sent; a response that cannot fit even
  after everything droppable is dropped is **refused with `RESULT_TOO_LARGE`** rather than
  silently emptied. Each tool has a budget-violation test built on a hostile-scale fixture —
  a 50,000-row query, a 900-field describe, a 10,000-component listing, a failed deploy with
  4,000 successes hiding three errors — and a malformed-org-response test.
- **Three resources** — `org://limits`, `org://deploy-history` and `org://coverage`. These
  are the cheaper path the tool descriptions point at: the client reads them without
  spending a tool call. They are bounded by the same rule, at a quarter of the budget, and
  a failed read returns the explanation as the body rather than a stack trace.
- **Context budgeting** — `BudgetedWriter` enforces a per-response token budget
  structurally, item by item, never by trimming a serialized string. The invariant has a
  property test over randomised inputs.
- **Cursors** — opaque, stateless, and bound to one org, so a cursor issued against a
  sandbox can never silently page against production.
- **SOQL guard** — a hand-written lexer plus a whitelist validator, with an adversarial test
  corpus. Rejects DML in code position, comments, statement smuggling and `FOR UPDATE`,
  while still accepting `WHERE Name = 'Update the contract'`.
- **Flow explanation** — Flow XML to a numbered step list that emits unknown element types
  rather than dropping them, and never unrolls a loop.
- **Two Tier 1 tools** — `deploy_validate` and `run_apex_tests`, registered only under
  `--allow-write`. Both poll with exponential backoff behind an explicit `wait`; running out
  of `wait` returns the id and a next step rather than an error.
- **Safety tiers** — read-only by default; `--allow-write` admits side-effecting tools.
  Tools above the enabled tier are not registered at all, and the server `instructions`
  say which flag would enable them.
- **Transports** — stdio (the default, and what goes in client configs), plus streamable
  HTTP at `/mcp` with the older HTTP+SSE transport at `/sse` for clients that have not
  moved. Loopback only unless `--allow-remote` is explicit, and cross-origin browser
  requests are refused even on loopback.
- **Two-phase confirmation** — built and tested with **zero Tier 2 tools registered**, so
  the write path is reviewable before it is reachable.
- **Org resolution** — reads the Salesforce CLI auth store and never writes it. An unknown
  alias is an error, never a silent redirect to the default org.
- **Telemetry** — present and provably inert (see below).

## Safety, in one table

|                    |                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------- |
| Default tier       | Read-only. `--allow-write` adds `deploy_validate` and `run_apex_tests`.                  |
| Tier 2 (mutating)  | **None registered in v1.** The gating machinery ships tested; the tools do not ship.     |
| Production writes  | Refused unless `--allow-production-write` is explicit.                                   |
| Unidentifiable org | Treated as production. We fail closed, and say that we did.                              |
| Credentials        | None handled, stored or written. If the `sf` CLI cannot resolve the org, neither can we. |
| Network binding    | Loopback only, unless `--allow-remote` is explicit.                                      |

## Telemetry

Off unless you ask for it, and **this build can send nothing**: the endpoint is `null` in
the source, so "sends nothing" is a structural fact rather than a promise. It is never
prompted for, never on by default, and never enabled when `CI` is set.

`--telemetry-print` dumps exactly what _would_ be sent so you can check the field list
rather than trust it. What would be sent: install id, version, node major, OS platform, tool
name, ok/error, error _code_ from a closed enum, a duration _bucket_, a truncated flag, and
a salted org hash. What is never sent: SOQL text, bind values, object/field/class/flow
names, record data, metadata content, org ids, usernames, instance URLs, aliases, file
paths, error messages, stack traces. The event is a closed struct of primitives with no
free-text field, and a test asserts the serialized event matches an allowlist.

## Not yet implemented

- The Tier 2 tools in `docs/DESIGN.md` §9.2 — the mutating tools the confirmation
  machinery already gates. Q1: none ship in v1.
- Benchmark numbers. `test/bench` exists but has produced nothing yet, and no figure goes in
  this README before it is measured.
- A published package name. `sf-mcp` is unscoped pending a scope decision.

## Design

[`docs/DESIGN.md`](docs/DESIGN.md) is the specification: data model, algorithms, the
failure-mode table that every test row maps to, and the reasoning behind the model-facing
tool descriptions. Read §7 (context discipline) and §8 (safety model) first; they are the
two things that make this server different from a CLI wrapper.

## Licence

MIT — see [LICENSE](LICENSE).
