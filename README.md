# sf-mcp

An MCP server that exposes a Salesforce org to any MCP client, with **hard context bounds on
every response** and **zero credential handling of its own**.

> **Status: pre-release scaffold.** Milestone 1 of [`docs/DESIGN.md`](docs/DESIGN.md) §15 is
> complete — the server starts, completes an MCP handshake, and enforces its safety tiers.
> **No tool is registered yet**, so `tools/list` is empty. Tool logic lands in milestones
> 4–6, and the full README (all eight required sections, with measured benchmark numbers)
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

Working, and covered by 285 tests:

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
- **Safety tiers** — read-only by default; `--allow-write` admits side-effecting tools.
  Tools above the enabled tier are not registered at all, and the server `instructions`
  say which flag would enable them.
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

- The eleven tools in `docs/DESIGN.md` §9.2 and the three resources in §10.
- HTTP transport. `--http` is parsed and then **refused with an explanation** rather than
  silently falling back to stdio, which would leave a client waiting forever.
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
