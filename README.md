# sf-mcp

An MCP server that lets an LLM agent work with a Salesforce org without handing it your
credentials and without any single answer being able to fill its context window.

> **Status: this README describes 0.1.3.** `npm view sf-mcp-server version` shows which
> version npm is serving. 0.1.3 no longer installs the `sf-mcp` command that 0.1.0 to 0.1.2
> did; run `sf-mcp-server`. One failed launch on Windows is on record, of 0.1.0 by an MCP
> client; a later launch check started 0.1.0 through 0.1.3 without a failure, and the cause
> is not known. See [First launch](#first-launch-read-this-before-configuring-a-client).
>
> `npm run check` is green: 30 files, 838 tests. Every tool has been driven against a real
> org over a real MCP handshake — [`docs/ORG-VALIDATION.md`](docs/ORG-VALIDATION.md) is the
> transcript, and [`docs/USER-TESTING.md`](docs/USER-TESTING.md) is the testing history:
> four personas over four rounds, twenty developer scenarios against the published 0.1.0,
> ten more against 0.1.3, the twenty findings they produced, and a launch check of every
> version. Read [Limitations](#limitations-and-known-gaps) before depending on it.

## The problem

An agent that wants to help with a Salesforce org today has three options, and all three are
bad.

**Shell out to the `sf` CLI.** The output is formatted for humans and unbounded. `sf data
query "SELECT Id, Name, Description FROM Account"` against an org with 50,000 accounts
returns every one of them. At roughly 400 bytes a row that is 20 MB, which is several million
tokens — more than any current model's context window, by a wide margin. The agent does not
get a truncated answer, it gets no answer: the session ends, the conversation is lost, and
whoever was using it starts again. The same happens on `sf sobject describe Account` in an
org with 900 custom fields, and on `sf project list metadata` in an org with 10,000
components. These are not unusual orgs; they are ordinary enterprise ones.

**Hand the agent org credentials.** Unacceptable in any org that matters, and not something a
security review approves twice.

**Hand-roll a wrapper per client.** Nobody does this twice, and the second team to need it
writes it again.

`sf-mcp` is the third option done once: an MCP server that borrows the Salesforce CLI's
existing auth store rather than holding credentials of its own, and that **cannot** return an
unbounded response, because the bound is enforced structurally in the single place every tool
result is built.

## Install

```bash
# In any MCP client's config. No install step: npx fetches it per run.
npx -y sf-mcp-server

# Or, if you already have the Salesforce CLI:
sf plugins install sf-mcp-server
sf mcp start
```

Requires Node ≥ 22.19 (the Salesforce client's HTTP layer, undici 8, runs on nothing older —
0.1.0 and 0.1.1 claimed 20.11 and were wrong) and an org the Salesforce CLI can already
resolve — check
with `sf org list`. If the CLI cannot reach your org, neither can this: it implements no login of its own.

### First launch: read this before configuring a client

Two things to know on first use.

**The first `npx` launch takes about 97 seconds.** It downloads and installs 378 packages —
the Salesforce CLI libraries this server deliberately reuses rather than reimplementing.
Measured on the machine described under [Measured numbers](#measured-numbers): 96.9 s cold,
5.2 s once the npx cache is warm. The MCP SDK's default startup timeout is 60 seconds, so a
client configured with `npx` will time out the very first time and work every time after.

Warm the cache once, before you configure the client:

```bash
npx -y sf-mcp-server --help
```

Or avoid `npx` at startup altogether, which is what I would do for a server you use daily:

```bash
npm install -g sf-mcp-server
```

```json
{ "mcpServers": { "salesforce": { "command": "sf-mcp-server", "args": [] } } }
```

**On Windows, one launch failure is on record and its cause is not known.** In round 5 of
[`docs/USER-TESTING.md`](docs/USER-TESTING.md), an MCP client starting
`npx -y sf-mcp-server@0.1.0` failed with `'sf-mcp' is not recognized as an internal or
external command`; the Node and npm versions were not recorded. The launch check in the same
document had the MCP SDK's stdio client launch 0.1.0, 0.1.1, 0.1.2 and a packed 0.1.3 through
`npx -y` on Windows (Node 24.19.0, npm 11.17.0), on 2026-09-16 and again on 2026-09-17 from
empty npm caches: all four started both times. The failure has not been reproduced, so nothing
in 0.1.3 is known to fix it. If you hit it, an issue that includes the output of
`node --version` and `npm --version` would help.

What 0.1.3 does change is which bin npx runs. `npx <package>` does not run "the package"; it
resolves a single bin name and runs that, and when every bin entry points at the same file,
npm returns the _first_ key rather than the one matching the package name. 0.1.0 to 0.1.2 list
`sf-mcp` first, so npm's rule picks `sf-mcp` for all three. 0.1.3 declares exactly one bin,
`sf-mcp-server`, and `test/unit/packaging.test.ts` runs npm's rule against the manifest.
0.1.0 to 0.1.2 also installed a command named `sf-mcp`; 0.1.3 does not, so a client config or
script that runs `sf-mcp`, for example after `npm install -g`, needs `sf-mcp-server` instead.

Client config, the whole thing:

```json
{ "mcpServers": { "salesforce": { "command": "npx", "args": ["-y", "sf-mcp-server"] } } }
```

From an empty directory on 2026-09-12, `npx -y sf-mcp-server@0.1.0 --help` fetched the
published package and printed the usage; the registry's tarball shasum matched a local
`npm pack` byte for byte. To work from a clone instead: `npm install && npm run build`, then
point the client at `node dist/bin/sf-mcp.js`, or `sf plugins link .` for the plugin.

## 60-second quickstart

From a clone, with no org configured, you can see the whole surface:

```bash
npm install && npm run build
node dist/bin/sf-mcp.js --help
```

Point a client at it with `--target-org <alias>` and the first thing the model receives is
the server's `instructions` — this is the text a real client received on 2026-09-12:

```
Org: "sfmcp-val", as configured with --target-org. It has not been contacted yet, so whether it is production is decided on the first tool call.
Read-only tools are enabled. Not registered (side-effecting): deploy_validate, run_apex_tests — restart with --allow-write. Not registered (mutating): dml_records, execute_anonymous_apex — restart with --allow-write --allow-mutating.
Every list is one bounded page (~6000 tokens); narrow your filter before you page, and check meta.truncation on every result.
```

Ask it _"how many accounts are in California?"_ and a model that has read that writes `SELECT
COUNT() FROM Account WHERE BillingState = :state` rather than paging 50,000 rows — and gets
`"count": 12500` back, in 305 bytes. Ask _"how many were created this year, by state?"_ and
`WHERE CreatedDate > :since GROUP BY BillingState` with `binds: { "since":
"2026-01-01T00:00:00Z" }` returns three rows: an ISO-8601 bind is written as a SOQL date
literal, which is what the org requires. Ask it _"what fields does Account have?"_ and it gets a
ranked shape, not a schema dump — plus a hint naming `fieldFilter` as the cheaper next step.

Every answer has this shape, and `meta` is not optional. This one is the first page of a
50,001-row query against a real org:

```json
{
  "data": { "records": ["… 55 rows …"], "totalSize": 50001, "returnedSoFar": 55 },
  "meta": {
    "org": { "alias": "sfmcp-val", "isProduction": false, "assumedProduction": false },
    "truncation": {
      "returned": 55,
      "withheld": 49946,
      "reason": "token-budget",
      "cursor": "eyJ2IjoxLCJrIjoic29xbCIsIm8iOiI5Zj...",
      "hint": "49946 of 50001 rows were withheld to stay within the response budget. Narrowing is usually the better answer: add a WHERE clause, or select fewer fields — wide rows are what exhausted the budget. Otherwise pass this cursor to fetch the next page."
    },
    "apiCalls": 1
  }
}
```

To try the HTTP transport instead:

```bash
node dist/bin/sf-mcp.js --http --port 3000
# sf-mcp: sf-mcp listening on http://127.0.0.1:3000 (streamable HTTP at /mcp, SSE fallback at /sse)
curl -s http://127.0.0.1:3000/
```

## Architecture

```mermaid
flowchart TB
  subgraph clients["MCP clients"]
    CD["Claude Desktop / Claude Code"]
    CU["Cursor · Copilot · Windsurf"]
  end

  subgraph front["Front doors — one binary"]
    NPX["npx sf-mcp-server<br/>(stdio)"]
    HTTP["--http<br/>streamable HTTP + SSE"]
    SFCLI["sf mcp start"]
  end

  subgraph core["Server core — pure, no ambient state"]
    REG["ToolRegistry<br/>tier-filtered at registration"]
    RT["defineTool runtime<br/>the ONLY place a result is built"]
    BUD["BudgetedWriter + cursors<br/>the response bound"]
    GATE["WriteGate<br/>tier · production · API budget · confirmation ledger"]
    TEL["Telemetry (opt-in, endpoint unset)"]
  end

  subgraph sfl["Salesforce layer — the one seam tests mock"]
    ORGP["OrgProvider<br/>(read)"]
    WORGP["WriteOrgProvider<br/>(2 enqueue + 2 mutate calls)"]
  end

  STORE["~/.sfdx + ~/.sf<br/>read, never written"]
  ORG[("Salesforce org<br/>REST · Tooling · Metadata")]

  CD --> NPX
  CU --> NPX
  CU --> HTTP
  NPX --> REG
  HTTP --> REG
  SFCLI --> REG
  REG --> RT --> BUD
  RT -.-> TEL
  RT --> ORGP
  REG --> GATE --> WORGP
  ORGP --> STORE
  ORGP --> ORG
  WORGP --> ORG
```

Three properties are worth naming, because the compiler enforces them rather than review:

- **`defineTool` is the only place a tool result is built.** A tool is a _body_ that returns
  items; it never constructs its own response, so it cannot opt out of the budget, the error
  rendering or the final fit-proof.
- **`WriteOrgProvider` is not a member of `OrgProvider`,** and the write connection is not a
  member of the session a read tool receives. A Tier 0 tool declares the narrow context type,
  so naming the write surface from one is a compile error — not a convention.
- **A Tier 2 tool cannot execute before it is confirmed.** It is declared as three functions
  — `plan`, `preview`, `execute` — and `defineConfirmedTool` is the only caller of `execute`,
  which it calls only after the confirmation token has been consumed and matched. The
  planning phase is handed a session with no write connection on it.

## Measured numbers

Everything below was printed by `npm run bench` on the machine stated, from fixtures
committed in `test/fixtures/`, or pasted from the real-org run in
[`docs/ORG-VALIDATION.md`](docs/ORG-VALIDATION.md). Re-run them and you will get your own.
**No figure in this README is an estimate**, and where something has not been measured, the
[Limitations](#limitations-and-known-gaps) say so.

Hardware: Intel Core 5 120U, 12 logical cores, 8 GB RAM, Windows 11, node v24.19.0.

### What comes back

From `test/bench/report.test.ts`, at the default 6,000-token budget:

| Scenario                  | Offered by the org           | Returned                   | Response | Est. tokens | API calls |
| ------------------------- | ---------------------------- | -------------------------- | -------- | ----------- | --------- |
| `soql_query`              | 50,000 rows                  | 40 rows                    | 19,403 B | 5,707       | 1         |
| `describe_object`         | 900 fields                   | 203 ranked fields          | 19,815 B | 5,828       | 1         |
| `list_metadata`           | 10,000 components            | 147 components             | 19,513 B | 5,740       | 1         |
| `get_deploy_status`       | 4,000 successes + 5 failures | **all 5 failures**         | 1,356 B  | 399         | 1         |
| `soql_query`, paged fully | 10,000 rows                  | 10,000 rows over 250 pages | —        | —           | 254       |

And from the real org, a scratch org loaded with 50,001 `Account` rows:

| Scenario                                          | Offered by the org | Returned                      | Response | ms    | API calls |
| ------------------------------------------------- | ------------------ | ----------------------------- | -------- | ----- | --------- |
| `soql_query`, four columns, one 200-char text     | 50,001 rows        | 55 rows + cursor              | 19,571 B | 745   | 1         |
| the next page, via the cursor                     | 50,001 rows        | 54 rows + cursor              | 19,467 B | 357   | 1         |
| `soql_query`, `SELECT Id`                         | 50,001 rows        | 200 rows (row cap) + cursor   | 6,385 B  | 664   | 1         |
| `list_metadata`, four types                       | 505 components     | 144 + cursor, `withheld: 361` | 19,584 B | 676   | 1         |
| `describe_object Account`                         | 59 fields          | 59, ranked                    | 4,981 B  | 1,012 | 1         |
| `describe_object Account` at a 1,000-token budget | 59 fields          | fits                          | 2,908 B  | 690   | 1         |

The `soql_query` row is the whole point: 50,001 rows offered, 19.6 KB returned, and the caller
told exactly how many were withheld and what to do instead. The `get_deploy_status` row is
the second point: a failed deploy whose three component errors and two test failures sit
under 4,000 successes returns **the five failures and a count**, in 1.4 KB — the successes
never reach the model at all.

The full-walk row is the honest price of stateless cursors: 254 API calls for 250 pages,
because resuming mid-batch costs one extra call (DESIGN.md §7.3). Every one of those 10,000
rows comes back exactly once, and that is asserted, not assumed.

### What it costs to work that out

From `test/bench/throughput.test.ts`:

| Operation                      | Scale                     | ms/op  | ops/sec |
| ------------------------------ | ------------------------- | ------ | ------- |
| Rank fields (§7.4)             | 900 fields                | 0.915  | 1,093   |
| Summarise an object            | 900 fields                | 0.040  | 25,151  |
| Presence diff (§7.5)           | 10,000 × 9,500 components | 10.382 | 96      |
| `BudgetedWriter` fill (§7.1)   | one 6,000-token page      | 0.042  | 24,081  |
| Token estimate                 | ~100 KB payload           | 0.148  | 6,755   |
| `soql_query` end to end        | 50,000 rows offered       | 0.403  | 2,484   |
| `describe_object` end to end   | 900 fields offered        | 2.002  | 500     |
| `list_metadata` end to end     | 10,000 components offered | 15.978 | 63      |
| `get_deploy_status` end to end | 4,000 successes offered   | 1.723  | 581     |

"End to end" means through argument validation, org resolution, paging, the budget writer,
cursor issue and the final fit-proof, with the Salesforce layer faked — so these are this
code's cost, not a network round trip.

The 10,000 × 9,500 diff at 10 ms is the number that matters for §7.5's O(n) rule: a quadratic
diff over 10,000 components is 100 million comparisons and would not appear in this table at
all.

### Test suite

838 tests across 30 files; `npx vitest run` reported a duration of 3.16 s on the machine
stated above. Coverage, from `npm run test:coverage`:

| Metric     | Covered   | %     | CI floor |
| ---------- | --------- | ----- | -------- |
| Statements | 2576/2693 | 95.65 | 85       |
| Branches   | 1739/1932 | 90.01 | 85       |
| Functions  | 506/530   | 95.47 | 85       |
| Lines      | 2324/2396 | 96.99 | 85       |

No test contacts a Salesforce org or an external service. The HTTP integration tests bind an
ephemeral port on `127.0.0.1` and drive it from the same process; nothing leaves the machine.
The real-org run is separate, scripted (`scripts/org-probe.mjs`, `scripts/http-probe.mjs`),
and written up rather than automated.

## Tools

Read tools are always available. The two side-effecting tools are **not registered at all**
without `--allow-write`, and the two mutating tools not without `--allow-write
--allow-mutating` — they never appear in `tools/list`, so a model cannot see them, call
them, or argue about them. The server `instructions` name the missing tools and the flags,
so the model tells you what to restart with instead of guessing.

| Tool                     | Tier | For                                 | Bound                                                                   |
| ------------------------ | ---- | ----------------------------------- | ----------------------------------------------------------------------- |
| `soql_query`             | 0    | records                             | 200 rows default, 2,000 hard, token budget first; `count` for `COUNT()` |
| `describe_object`        | 0    | an object's shape and ranked fields | ranked page; `fieldFilter` for the rest                                 |
| `list_metadata`          | 0    | what exists, by type                | budget-bounded page + cursor                                            |
| `retrieve_metadata`      | 0    | source content                      | paths by default; inlining capped per component                         |
| `diff_orgs`              | 0    | comparing two orgs                  | O(n); content mode refuses above 200 components                         |
| `list_apex_classes`      | 0    | the Apex index                      | name and size only by default                                           |
| `explain_flow`           | 0    | a Flow as ordered steps             | numbered steps; loops marked and never unrolled                         |
| `org_limits`             | 0    | governor limits                     | small by construction; costs no daily API request                       |
| `get_deploy_status`      | 0    | why a deploy failed                 | failures first, successes as a count                                    |
| `deploy_validate`        | 1    | will this source deploy?            | check-only by type; `wait` polls with backoff                           |
| `run_apex_tests`         | 1    | running tests                       | failures first, stack traces dropped                                    |
| `execute_anonymous_apex` | 2    | running a block of Apex             | body ≤ 10,000 chars, shown verbatim in the plan; log only on request    |
| `dml_records`            | 2    | insert / update / delete / upsert   | ≤ 200 records, one atomic call; plan lists every record                 |

Three resources cost no tool call at all: `org://limits`, `org://deploy-history` and
`org://coverage` — the last sorted worst-first, so what survives truncation is what to act on.

`retrieve_metadata` in its default files mode writes what it retrieves under
`<project-dir>/.sf-mcp/retrieved/<alias>/`. That directory is org content; it is in this
repository's `.gitignore`, and it should be in yours.

### Two-phase confirmation

Every Tier 2 call without a `confirmationToken` is a **preview**: it returns a plan listing
every effect and a token, and executes nothing. Calling again with the same arguments and
the token executes exactly once. A token is refused — without a write — if it is presented
twice, after five minutes, with different arguments, against a different org, or to a
different server process. From the real org:

```
## execute_anonymous_apex {"apexCode":"System.debug('sf-mcp probe');","includeDebugLog":true}
{"data":{"executed":false,"plan":{"kind":"anonymous-apex","summary":"run 29 characters of anonymous Apex against \"sfmcp-val\", returning the debug log","effects":[{"verb":"execute","target":"AnonymousBlock","detail":"System.debug('sf-mcp probe');"}],"reversible":false,"confirmationToken":"b4cc7147…","expiresAt":"2026-09-12T05:23:20.065Z"},"unknowns":["Anonymous Apex can do anything the authenticated user can do, …"],"nextStep":"Nothing has run. Show the code in plan.effects[0].detail to the user, and only if they approve it, call again with the same apexCode and this confirmationToken."}}

## the same call with the token          → {"executed":true,"compiled":true,"succeeded":true,…,"debugLog":"…USER_DEBUG|[1]|DEBUG|sf-mcp probe…"}
## the same token a third time            → CONFIRMATION_MISMATCH: This confirmation token has already been used. …
## a token twenty seconds past its expiry → CONFIRMATION_EXPIRED: This confirmation expired at 2026-09-12T05:42:04.696Z. …
```

A `dml_records` preview for `update`, `delete` and `upsert` reads the org first, so the plan
says `Amount: 100 → 500`, not `Amount = 500`, catches a missing record before a human
approves a call that would fail on it, and — because the current values are inside the
hashed plan — a record that changes underneath the caller invalidates the confirmation.

## Safety

|                    |                                                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default            | Read-only. `--allow-write` adds `deploy_validate` and `run_apex_tests`, and nothing else.                                                                              |
| Tier 2 (mutating)  | `--allow-mutating` (which needs `--allow-write`) adds `execute_anonymous_apex` and `dml_records`. Every call is a preview until confirmed with a single-use token.     |
| `deploy_validate`  | Cannot become a deploy: `checkOnly` is the literal type `true`, and no sibling method deploys.                                                                         |
| `dml_records`      | Cannot partly apply: `allOrNone` is the literal type `true`, the cap is the API's own atomicity boundary, and a response the org did not fully account for is refused. |
| Production writes  | Refused unless `--allow-production-write` is explicit, which is itself rejected without `--allow-write`. Verified against a production-classified org.                 |
| Unidentifiable org | Treated as production. Fails closed, and the message says which of the two it is.                                                                                      |
| API budget         | Side-effecting and mutating tools refuse at ≥95% of the daily request limit, with the figures.                                                                         |
| Credentials        | None handled, stored, or written. The CLI auth store is read and never written.                                                                                        |
| Local filesystem   | `sourcePath` arguments are confined to `--project-dir`; traversal outside it is refused, not clamped.                                                                  |
| Network binding    | Loopback only unless `--allow-remote`. `Origin` and `Host` are checked on **every** HTTP request.                                                                      |
| SOQL               | Bind variables only; a hand-written lexer rejects DML and `FOR UPDATE` in code position.                                                                               |

Why `deploy_validate` and `run_apex_tests` are gated even though neither persists data: a
check-only deploy takes an **org-wide deploy lock** and can block a colleague's real
deployment, and a test run **enqueues async Apex** against a daily limit. Both are side
effects on a resource other people share.

Why Tier 2 has its own flag: an operator who wants an agent that can validate a deploy and
run tests has asked for something quite different from an agent that can execute arbitrary
Apex, and `--allow-write` should not hand them both.

The HTTP `Origin` check is not theatre. A local MCP server is not attacked over the network;
it is attacked through the browser. Any page you visit can issue a cross-origin `POST
http://127.0.0.1:3000/mcp`, and a firewall cannot help, because the request comes from inside
your machine.

## Configuration

| Flag                        | Default     | Effect                                                                                  |
| --------------------------- | ----------- | --------------------------------------------------------------------------------------- |
| `--allow-write`             | off         | Registers the Tier 1 tools.                                                             |
| `--allow-mutating`          | off         | Registers the Tier 2 tools. Needs `--allow-write`; refused on its own.                  |
| `--allow-production-write`  | off         | Permits a Tier 1 or Tier 2 call against a production org. Needs `--allow-write`.        |
| `--max-response-tokens <n>` | `6000`      | Per-response budget. Range 1,000–50,000.                                                |
| `--target-org <alias>`      | CLI default | Org to expose. An unknown alias is an error, never a fallback.                          |
| `--api-version <version>`   | org maximum | Pins the REST API version.                                                              |
| `--project-dir <path>`      | cwd         | Root that `sourcePath` arguments are confined to, and where `retrieve_metadata` writes. |
| `--http`                    | off         | Serve HTTP instead of stdio.                                                            |
| `--port <n>`                | `3000`      | HTTP port. `0` asks the OS for a free one, and the server prints it.                    |
| `--host <host>`             | `127.0.0.1` | HTTP host. Non-loopback requires `--allow-remote`.                                      |
| `--allow-remote`            | off         | Permits a non-loopback bind and relaxes the Origin/Host check.                          |
| `--telemetry`               | off         | Opt in. Also `SF_MCP_TELEMETRY=1`. Never on when `CI` is set.                           |
| `--telemetry-print`         | off         | Print exactly what telemetry would send, and send nothing.                              |

A bad combination is refused at startup with exit code 2 and a two-line message, before any
handshake — `--allow-mutating` alone, `--allow-production-write` alone, a budget outside the
range, an unknown flag.

`sf mcp start` takes the same options as oclif flags and round-trips them through the same
parser, so there is one set of defaults and one place the loopback refusal lives.

### Telemetry

Off unless you ask, and **this build can send nothing**: the endpoint is `null` in the source,
so "sends nothing" is a structural fact rather than a promise.

What would be sent: install id, version, node major, OS platform, tool name, ok/error, an
error _code_ from the closed enum, a duration _bucket_, a truncated flag, and an org hash
salted with the install id — so the same org hashes differently on different installs.

What is never sent: SOQL text, bind values, object/field/class/flow names, record data,
metadata content, org ids, usernames, instance URLs, aliases, file paths, error messages,
stack traces. The event is a closed struct of primitives with no free-text field, and a test
asserts the serialized event matches an allowlist. `--telemetry-print` dumps it so you can
check rather than trust.

## Limitations and known gaps

**First release.** 0.1.0 is the first version on npm, published 2026-09-12 by hand; releases
are not yet automated (`openspec/changes/publish-release`).

**Run against one scratch org and two Dev Hubs, by its author.** Every tool, both transports
and the `sf` plugin path have been driven against a real org, and the transcript is in
[`docs/ORG-VALIDATION.md`](docs/ORG-VALIDATION.md). That document also lists what was not
exercised: a 900-field object, content-mode `diff_orgs`, an org whose type cannot be
determined, a rate-limited org, an expired session, a permission-restricted user, the SSE
fallback transport, and anything other than Windows. The adapter to `@salesforce/core` and
`source-deploy-retrieve` is still exercised by no unit test, by design; the
scripted run is its evidence.

**The token estimator has not been validated against a real tokenizer.** `ceil(utf8Bytes /
3.4)` is deliberately pessimistic for JSON, and the budget is enforced against it exactly —
but 3.4 is a considered choice, not a ratio measured against any model's tokenizer, and this
README therefore states no bytes-per-token accuracy figure. If the true ratio is worse than
3.4 for your content, responses will be larger in tokens than the budget implies. It is one
constant in `src/context/budget.ts`.

**A hang that is now explained.** `run_apex_tests` for a class that does not exist used to
produce no response at all on an org with no Apex in it. The Tooling API's
`runTestsAsynchronous` never answers when such a name arrives as its comma-separated
`classNames` form, and refuses it in about a second when it arrives as
`tests: [{ className }]`; this server sent the first form until 2026-09-19 (finding 11 in
[`docs/USER-TESTING.md`](docs/USER-TESTING.md), with the measurements). It still has no
per-call deadline of its own, so the MCP client's timeout remains the backstop for anything
else an org declines to answer.

**MCP clients time out.** The SDK's default request timeout is 60 seconds. A `wait` larger
than that on `deploy_validate` or `run_apex_tests` will outlive a client that does not reset
its timeout on progress notifications; this server sends them, but whether the client honours
them is the client's setting.

**HTTP mode has no authentication.** None. It binds loopback, checks `Origin` and `Host`, and
that is the whole of the arrangement. `--allow-remote` does not add auth; it removes those
checks, and it is only correct behind your own authenticating proxy.

**`deploy_validate` needs local source.** It resolves components from `sourcePath` on the
machine running the server, so it is useful from a checkout and not from a client with no
working copy.

**Content-mode `diff_orgs` is capped at 200 components** and refuses rather than truncating
above it. A shortened diff reads as "these are the differences", which would be wrong rather
than merely incomplete.

**`dml_records` refuses above 200 records and refuses nested values.** Both are deliberate:
200 is the sObject Collections API's atomicity boundary, and a relationship-traversal upsert
is an operation whose effect this server cannot state completely in a preview. Bulk loads
belong in `sf data import` or the Bulk API, not in an agent's context window.

**Progress notifications are capped at 16 per call** and each message is truncated. A tool
that polls for the full 120 seconds makes eight checks, so the cap is slack — but it is a
cap, not an assumption about the caller.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). `npm run check` (lint + format + typecheck + test +
build + a check on what `npm pack` would publish) must be green, and CI additionally enforces
the coverage floor.

**Releases are automated but unarmed.** `.github/workflows/release.yml` runs semantic-release
on every push to `main`: it reads the Conventional Commits since the last `vX.Y.Z` tag, decides
the version, writes the changelog, publishes to npm and creates the GitHub release. It is
skipped — not failed — until someone adds an `NPM_TOKEN` repository secret, which is the one
step a maintainer has to take deliberately. 0.1.0 to 0.1.3 were published by hand; their tags
were reconstructed from the `gitHead` each version recorded on npm.

[`docs/DESIGN.md`](docs/DESIGN.md) is the specification, and it is worth reading before the
code: §7 (context discipline) and §8 (the safety model) are the two things that make this
different from a CLI wrapper, §11 is the failure-mode table every test row maps to, and §17
lists the places the design turned out to be wrong.

## Licence

MIT — see [LICENSE](LICENSE).
