# Four-persona, four-round testing

`sf-mcp` at the working tree of 2026-09-12, before its first publish. Four personas, each
with a different purpose and a different way of using the server, took four rounds at it:
find bugs, fix them, retest, widen. All four were driven by the author with scripts, against
the real org described in [ORG-VALIDATION.md](ORG-VALIDATION.md) — they are four lenses, not
four people, and this document says so rather than pretending otherwise.

Every quoted output is pasted from a probe run. The findings table at the end states, per
finding, whether it was fixed, where the fix is, and which test would now catch it.

## The personas

| Persona | Who                                   | Purpose                                                                  | How they use it                                                                   |
| ------- | ------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| **A**   | First-time user, following the README | Get an agent talking to an org in an afternoon                           | Does exactly what the README says, in order, and stops when it does not work      |
| **B**   | CI / platform engineer, headless      | Wire it into automation: exit codes, transports, `sf` plugin, no prompts | stdio and HTTP handshakes from scripts; bad flags; `sf mcp start`; forged headers |
| **C**   | Skeptical admin of a large org        | Prove the context bound holds on real data before trusting an agent      | 50,001 rows, 505 components, budgets down to the minimum, paging, flows           |
| **D**   | Security reviewer                     | Break the write path                                                     | Injection, traversal, replay, expiry, cross-org, production, Origin/Host, startup |

## Round 1 — first contact

The tree as found: nine Tier 0 tools and two Tier 1 tools shipped; the two Tier 2 tools and
their gate existed as uncommitted work with no tests, and `npm run check` was red.

**Persona A** could not get past the install block. `npx -y sf-mcp` fetches a package of that
name that already exists on npm and belongs to someone else (`sf-mcp@1.3.2`, a different
project that wraps the `sf` CLI). From a clone, `npm install && npm run build && node
dist/bin/sf-mcp.js --help` worked. Connected to the scratch org, the first thing A read was:

```
Org: none resolved yet. The first tool call will resolve one, or tell you how to authenticate.
```

— with `--target-org sfmcp-val` on the command line. A reasonably asked "which org, then?"
**Finding 3.** A's first query, `SELECT COUNT() FROM User`, came back as
`{"records":[],"totalSize":7,"returnedSoFar":0}`, which A read as "no users". **Finding 5.**
A's `describe_object` of a misspelled object was told to "check the org is reachable, then
retry", and retried. **Finding 1.**

**Persona B** completed a stdio handshake in 3,333 ms and got a clean `tools/list`. Every
bad flag combination exited 2 with a two-line message; nothing prompted. B's
`run_apex_tests` for a class that did not exist did not answer within the SDK client's
60-second timeout — twice. **Finding 11.** B's `deploy_validate` with a `--project-dir` that
was a POSIX-style path was told the org rejected a request that never reached the org:

```
UPSTREAM_ERROR: The org rejected or failed the request: C:\c\Users\…\force-app: File or folder not found
Remediation: Check the org is reachable with `sf org display`, then retry. …
```

**Finding 7.** (The path was B's mistake; the message was the server's.)

**Persona C** loaded 50,000 accounts through `execute_anonymous_apex` and asked for them
all. 55 rows, 19,571 bytes, a cursor, and `withheld: 49946`. The next page was 54 rows for
one API call. `list_metadata` over 505 components returned 144 and said so. C's
`retrieve_metadata` wrote its files to `<cwd>/.sf-mcp/retrieved/…`, which was the repository
checkout, and `git status` showed a new untracked directory of org content that nothing
ignored. **Finding 4.** C's `explain_flow` of a Salesforce-shipped flow rendered all three
steps as "unreachable from start" with "loops back" on every connector of a flow that has no
loop. **Finding 9.**

**Persona D** sent `DELETE FROM Account` and `… FOR UPDATE` through `soql_query`, a
`../../../Windows/System32` `sourcePath`, a browser `Origin`, a forged `Host` (over a raw
socket, because `fetch` drops the header), a tampered cursor, and `--allow-mutating` on its
own. Every one was refused with the code the design names. D's upsert on a field the org does
not have was told to retry against a reachable org. **Finding 6.** D could not confirm a
Tier 2 plan against production because there was no production-classified org yet.

Also in round 1, from the unit-test side while the Tier 2 tests were being written: a plan
too large for the budget was refused by the runtime **after** a confirmation token had
already been issued for it (**Finding 12**), and an execute-anonymous response that was an
array reached the "did not say whether it compiled" branch as though it were a result object
(**Finding 13**).

Round 1 verdicts: A — would not adopt as-is (install block, three confusing answers). B —
would adopt for read-only automation; would not schedule test runs until finding 11 is
understood. C — would adopt: the bound held on real data. D — would adopt the read tier;
wanted the write tier retested after fixes.

## Round 2 — fixes and retest

Fixed between rounds: findings 1, 2, 3, 4, 5, 6, 7, 8, 12, 13 (see the table). The Tier 2
tools were completed with 138 tests of their own (`anonymousApex.test.ts`, `dml.test.ts`,
`mutatingTools.test.ts`) and the gate went green: 27 files, 784 tests at that point.

**A** re-read the first line:

```
Org: "sfmcp-val", as configured with --target-org. It has not been contacted yet, so whether it is production is decided on the first tool call.
```

`SELECT COUNT() FROM Account WHERE BillingState = :state` now answers `"count":12500`. The
misspelled describe says:

```
NOT_FOUND: The org has no such thing (NOT_FOUND): The requested resource does not exist
Remediation: Names are API names and are case-sensitive. describe_object lists an object and its fields, …
```

**B** went through the `sf` plugin path: `sf plugins link .` then `sf mcp start --help`
listed every flag including `--allow-mutating`; a handshake through `sf mcp start` succeeded
in 5,117 ms (the CLI's startup on top of the server's). Over HTTP, a foreign `Origin` got
403, a forged `Host` got 403, a `GET /mcp` with no session got 400, and the SDK's streamable
client completed a handshake in 22 ms and ran a query. B's missing-class test run now
answered in 783 ms with `NOT_FOUND … Invalid ID or name: NoSuchTestClass` — and could not
be made to hang again. Finding 11 stays open as "not reproduced".

**C** ran the Tier 2 tools for real: an insert previewed as two `create` effects with no
query issued, applied atomically, and returned both ids; an update previewed as
`Name: "sf-mcp probe A" → "sf-mcp probe A (updated)"; Industry: null → "Technology"`; a
type-violating update was refused by the org and reported as `applied: false` with the org's
`JSON_PARSER_ERROR` and the submitted id; a delete read the describe, named each record by
`Name` and listed the cascading child objects; the delete's token, presented again, was
refused. C's `explain_flow` of the Salesforce-shipped flow now starts at the element named in
`<startElementReference>` and marks nothing as a loop.

**D** replayed a used token (refused in 2 ms, "already been used"), presented a token with
different code (refused, and the original code could not use it afterwards either), and ran
a compile failure and a runtime failure through to the org, which came back as
`compiled:false` and `compiled:true, succeeded:false` respectively, with different
`nextStep` text.

Round 2 verdicts: A — would adopt from a clone; still cannot install from npm (the rename
was applied in this tree; 0.1.0 was published as `sf-mcp-server` on 2026-09-12, after this
round). B — would adopt over stdio and HTTP.
C — would adopt, including the write tier, for a sandbox. D — one more round on the gate.

## Round 3 — the edges

**A** tried the smallest budget the server allows, `--max-response-tokens 1000`: a wide query
returned 2,552 bytes and a describe 2,908 bytes, both under it. `describe_object` with
`fieldFilter: "Billing"` returned 9 of 59 fields.

**B** asked `retrieve_metadata` for a class that does not exist and got `missing: [{…,
"reason": "The org did not return this component."}]` with `isError: false` — a listing
with a gap, not a failure, which is what a script wants. `deploy_validate` on a path that
does not exist now says:

```
INVALID_ARGUMENT: A local path does not exist on the machine running this server: …\no-such-dir: File or folder not found
Remediation: sourcePath is resolved on the machine running this server, inside --project-dir. …
```

B also caught one `org_limits` call against a Dev Hub that failed with a completely empty
detail — `UPSTREAM_ERROR: The org rejected or failed the request: ` and nothing after the
colon. The next call, and every one after, succeeded. **Finding 10.**

**C** ran `diff_orgs` in presence mode between the scratch org and a Dev Hub (`ApexClass`,
`Flow`): 3,138 bytes, every difference labelled by status. A `SELECT Id FROM Account` with
`maxRows: 2000` filled the budget and stopped with a cursor rather than the row cap.

**D** waited. A plan previewed at 05:37:04Z with `expiresAt` 05:42:04Z was confirmed at
05:42:25Z:

```
CONFIRMATION_EXPIRED: This confirmation expired at 2026-09-12T05:42:04.696Z. Plans are valid for 5 minutes, … Nothing has been executed.
```

Then D found a production-classified org (the `orgfarm-dev` Dev Hub reports
`isProduction: true`) and pointed all three write tools at it with `--allow-write
--allow-mutating` and without `--allow-production-write`:

```
PRODUCTION_WRITE_NOT_ALLOWED: Refusing to write to "orgfarm-dev" (…): this org is production, and the server was started without --allow-production-write.
```

— from `execute_anonymous_apex`, `dml_records` and `deploy_validate` alike, each in under
500 ms, before any of them opened a write connection. A read against the same org worked.
Finally D previewed a plan against the scratch org and presented it against a different,
non-production org:

```
CONFIRMATION_MISMATCH: This confirmation was issued for org "sfmcp-val" (…) but was presented against "pbo" (…). A plan approved for one org is never valid for another. Nothing has been executed.
```

and the token was spent by the attempt.

Round 3 verdicts: A, B, C, D — would adopt. D's remaining reservation is the one the README
states: HTTP mode has no authentication of its own.

## Round 4 — regression

Every scenario from rounds 1 to 3 was rerun in one batch against the same org after the last
code change, with the gate green at 27 files and 800 tests, coverage 95.62% statements /
89.92% branches / 95.44% functions / 96.97% lines:

| Scenario                                          | Result                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| stdio handshake, default and both write flags     | 9 and 13 tools; instructions name the configured org                                   |
| six Tier 0 reads                                  | all `isError: false`, every body under 19,601 bytes                                    |
| six hostile reads                                 | all refused with `SOQL_REJECTED`, `NOT_FOUND`, `ORG_NOT_FOUND`, `INVALID_ARGUMENT`     |
| 50,001-row walk, two pages                        | 55 then 54 rows, 19,571 and 19,467 bytes, one API call each                            |
| bare `COUNT()`                                    | `count` present                                                                        |
| `explain_flow`, both flows                        | all steps reachable, no false loops                                                    |
| anonymous Apex: preview, confirm, replay          | executed once; replay refused in 2 ms                                                  |
| anonymous Apex compile failure                    | `compiled: false`, nothing ran                                                         |
| DML lifecycle, ten calls                          | insert, update, refused update, refused upsert, delete, refused replay — as in round 2 |
| `run_apex_tests`, real class, waited              | 3 methods, 1 failure first, 2,172 ms                                                   |
| `run_apex_tests`, missing class                   | `NOT_FOUND` in 638 ms                                                                  |
| `deploy_validate`, inside and outside the project | `Succeeded` / `PATH_OUTSIDE_PROJECT`                                                   |
| `--allow-mutating` alone                          | server exits 2 before the handshake                                                    |
| `sf mcp start` handshake                          | same instructions and tool list as the binary                                          |
| HTTP: Origin, Host (raw), sessionless GET, SDK    | 403, 403, 400, handshake ok                                                            |

Nothing regressed. Finding 11 did not recur in this round either.

## Round 5 — twenty developers against the published 0.1.0

After 0.1.0 was on npm, twenty developer scenarios were run against it — the first through
`npx -y sf-mcp-server@0.1.0` exactly as a client would spawn it, the rest against the same
code from the clone once the first scenario had shown why `npx` mattered. Each row is one
developer with one purpose; "pass" means the answer was correct and actionable, quoted from
the run where it was not.

| #   | Developer                                 | What they did                                                                                                | Result                                                                                                                                                                                  |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Windows user, Claude Desktop config       | `npx -y sf-mcp-server@0.1.0`, spawned by an MCP client                                                       | **Failed**: `'sf-mcp' is not recognized as an internal or external command`. **Finding 14.**                                                                                            |
| 2   | Has a CLI default org, passes no flag     | `org_limits` with no `--target-org`                                                                          | pass — resolved the CLI default (`qa`), named it in `meta.org`                                                                                                                          |
| 3   | Uses a username, not an alias             | `--target-org test-…@example.com`                                                                            | pass — `meta.org.alias` still reports the alias                                                                                                                                         |
| 4   | Data analyst, relationship query          | `SELECT Id, Name, Owner.Name, (SELECT Id FROM Contacts) FROM Account`                                        | worked, but every `Owner` carried an `attributes` object. **Finding 15.**                                                                                                               |
| 5   | Data analyst, date filter with a bind     | `WHERE CreatedDate > :since`, `binds: { since: "2026-01-01T00:00:00Z" }`                                     | **Failed** at the org: `must be of type dateTime and should not be enclosed in quotes`. **Finding 16.**                                                                                 |
| 6   | Data analyst, mistakes                    | missing bind; `WHERE` with nothing after it; a field that does not exist                                     | pass — `SOQL_REJECTED` naming the placeholder; `INVALID_ARGUMENT (MALFORMED_QUERY)` with the org's caret; `INVALID_ARGUMENT (INVALID_FIELD)`                                            |
| 7   | Platform engineer, HTTP                   | second server on a port already in use                                                                       | pass — `Port 61661 on 127.0.0.1 is already in use. Pass --port with a free port, or stop whatever is holding it.`                                                                       |
| 8   | Platform engineer, network                | `--host 0.0.0.0` without `--allow-remote`; then with it                                                      | pass — refused with exit 2 and the reason; with the flag, starts and prints a warning naming the risk                                                                                   |
| 9   | Windows developer, awkward paths          | `--project-dir "…\sfmcp probe space"`; `force-app\main\default\classes`; an absolute path; `..\sibling`      | pass — backslashes and the space resolve; the sibling escape is `PATH_OUTSIDE_PROJECT`                                                                                                  |
| 10  | CI engineer, the `sf` plugin              | `sf mcp start --json` and without, one initialize on stdin                                                   | pass — the JSON-RPC response is the only thing on stdout either way                                                                                                                     |
| 11  | Apex developer, test runs                 | `RunLocalTests` waited; a suite that does not exist; reading a finished run by id; a conflicting `testLevel` | pass — 3 methods with the failure first; `NOT_FOUND (INVALID_INPUT)`; `enqueued: false` on the re-read; `INVALID_ARGUMENT` explaining what would have run instead                       |
| 12  | Release engineer, validation by component | `components` without `sourcePath`; both together                                                             | schema refusal (`sourcePath` is required; `components` narrows it), then a one-component validation                                                                                     |
| 13  | Flow developer with the XML in hand       | `explain_flow` with `xml` and no org call, a self-loop                                                       | pass — one step, `loops back to step 1`, `apiCalls: 0`                                                                                                                                  |
| 14  | Metadata developer, filters               | `namePattern: "Acc*"`; `modifiedSince` ISO; `modifiedSince: "yesterday"`                                     | first two pass; the third **silently listed everything**. **Finding 17.**                                                                                                               |
| 15  | Admin, the big describe                   | `describe_object Account` with `verbose: true`; `Contact` with `fieldFilter`                                 | pass — 19,936 bytes, under the budget; 4 of 60 fields                                                                                                                                   |
| 16  | Client integrator, wrong types            | `maxRows: "twenty"`; `verbose: "yes"`                                                                        | pass — MCP `-32602` naming the argument and the expected type                                                                                                                           |
| 17  | Privacy-minded operator                   | `--telemetry-print`                                                                                          | pass — the exact event printed: no names, no SOQL, an org hash; `installId` is `"unknown"` when telemetry is off                                                                        |
| 18  | Multi-org developer, cursors              | a cursor from one org presented to another; the same cursor with a different query                           | pass — `CURSOR_ORG_MISMATCH`; `CURSOR_INVALID` ("the arguments changed")                                                                                                                |
| 19  | Data loader, upsert on a real external id | a fresh `Ext_Id__c` field; upsert twice, the second matching one record                                      | first attempt refused by the org with `No such column` — the new field had no field-level security. After a permission set: 2 created, then 1 matched + 1 created, `createdCount` right |
| 20  | Careful reviewer, same org two names      | preview with the alias, confirm with the username of the same org; 200- and 60-record previews               | pass — the token is bound to the org id, not the alias, so it was accepted; both previews fit the default budget (14,327 and 5,124 bytes)                                               |

Developer 19's first attempt also showed that the org's `No such column` message is what a
user sees when the column exists but their user cannot see it; the `INVALID_FIELD`
remediation now says so.

## Round 6 — ten more people, against 0.1.3

The twenty-developer round tested what was on npm. This round tested the tree that will
become 0.1.3, and deliberately went where nobody had been: an empty auth store, parallel
calls, cancellation, resource caching, hostile text, an oversized field, the SSE transport
nobody had ever driven, and the repository's own documentation.

| #   | Person                                   | What they did                                                                                   | Result                                                                                                                     |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | Follows the README's global-install path | `npm install -g <tarball>`, then a client spawning the bare `sf-mcp-server` command             | pass — on PATH, handshake fine. 31.4 s on the very first launch after install, 1.7–2.1 s warm; the clone is 1.5 s          |
| 2   | Has never authenticated an org           | server started against an empty auth store                                                      | pass — `NO_ORGS_AUTHENTICATED`, and the remediation is the literal `sf org login web --alias <alias>`                      |
| 3   | Reads the README against the code        | checked every claim, count and anchor                                                           | **Failed** — the status block said 0.1.3 was published when npm was at 0.1.2, and four figures were stale. **Finding 20.** |
| 4   | An agent reading tool descriptions       | does every tool and flag a description names actually exist?                                    | pass — and now enforced by `descriptions.test.ts` rather than by reading                                                   |
| 5   | Impatient client, six calls at once      | six tools in parallel on one server                                                             | pass — all six correct, 4.3 s wall for the set                                                                             |
| 6   | Cancels a slow call                      | aborted a 90-second `run_apex_tests` after 1.5 s                                                | pass — aborted promptly, and the session was still healthy afterwards                                                      |
| 7   | Reads the resources repeatedly           | each resource twice, then an unknown URI                                                        | pass — 650 ms then 2 ms, byte-identical; `org://nope` refused as not found                                                 |
| 8   | Puts hostile text in a record            | quotes, a backslash, newline, tab, emoji and `<script>` through DML, read back, then by bind    | pass — round-trip byte-identical, and an injection attempt passed as a bind matched 0 rows                                 |
| 9   | One enormous field value                 | an Account whose Description is 30,000 characters, queried at the default budget                | pass — `RESULT_TOO_LARGE` naming long text as the likely cause and what to do instead                                      |
| 10  | Security reviewer, the HTTP surface      | the SSE fallback transport, session id, `DELETE /mcp`, reuse after delete, `PUT`, 404, bad JSON | pass — SSE connects in 50 ms and lists 9 tools; every odd request gets a correct status and a JSON-RPC error               |

Two things worth recording that are not defects. Salesforce cannot filter on a long-text
field at all, so person 8's bind query was refused by the org rather than by this server, and
the org's own message says exactly that. And person 1's 31-second first launch is Windows
indexing a freshly installed tree, not startup cost: the second launch took 1.7 seconds.

## Launch check — every version through `npx`, spawned by the MCP SDK's stdio client

Finding 14 had been seen once (round 5, row 1), with the Node and npm versions not recorded,
and finding 19 was worked out from npm's bin-selection rule rather than seen in a run. So every
published version, and 0.1.3 packed but not published, was started the way a client configured
with `npx` starts it: `@modelcontextprotocol/sdk` 1.30.0's `StdioClientTransport` spawning
`npx -y <spec>`, then `initialize` and `tools/list`. Windows, Node 24.19.0, npm 11.17.0.

On 2026-09-17 the spawn used the SDK's default environment plus a new, empty npm cache for each
version, so every launch downloaded and installed its dependencies first. The `initialize`
timeout was raised to 300 s so that a slow install could not pass for a failed start. Each time
runs from spawn to the `initialize` response, and the tool list followed within 0.1 s. The 0.1.3
tarball was packed from `74b2c90` after `npm run check` had built it, and launched on its own
after the other three. The 2026-09-16 run used the same transport and `npx -y`
spawn on the same machine; what its times span, and whether its npm cache was empty for 0.1.2
and 0.1.3, were not recorded.

| Spec                       | 2026-09-16                     | 2026-09-17, empty npm cache |
| -------------------------- | ------------------------------ | --------------------------- |
| `sf-mcp-server@0.1.0`      | started, 9 tools, 49.2 s, cold | started, 9 tools, 66.6 s    |
| `sf-mcp-server@0.1.1`      | started, 9 tools, 57.1 s, cold | started, 9 tools, 54.6 s    |
| `sf-mcp-server@0.1.2`      | started, 9 tools, 2.6 s        | started, 9 tools, 50.9 s    |
| 0.1.3 as `file:<path>.tgz` | started, 9 tools, 4.2 s        | started, 9 tools, 58.2 s    |

Nothing failed. The round 5 failure has not been reproduced, its cause has not been identified,
and 0.1.3's single bin is not known to fix it. 0.1.1 announced itself as 0.1.0 in both runs,
which is the bug fixed in 0.1.2.

Two numbers bear on finding 18 without settling it. 0.1.0's 66.6 s is longer than the SDK's
default request timeout (`DEFAULT_REQUEST_TIMEOUT_MSEC = 60000` in its `shared/protocol.js`),
so a client left at that default would have timed out on that launch. And every launch on
2026-09-17 was faster than the 96.9 s recorded for finding 18; why they differ has not been
investigated. Removing the unused `jsforce` dependency on 2026-09-19 took the runtime tree from
484 packages and 150 MB to 435 and 92 MB, and a cold launch of the result took 79.6 s — inside
the spread above, so the download is smaller but no launch-time claim follows from one run.

After 0.1.3 was published, on 2026-09-19, `npx -y sf-mcp-server` with an empty npm cache
resolved 0.1.3 from the registry and started: 9 tools, 115.4 s from spawn. That is finding
18's first-launch cost again, nearly twice the SDK's default timeout, and it shows the times
above are not an upper bound — the same work took anywhere from 50.9 s to 115.4 s on one
machine.

To repeat this with a local tarball, pass it to npx as `file:C:/path/x.tgz`. A bare path makes
npx treat it as a command, and Windows opens the file. Keep the path short: cmd.exe has failed
on very long ones.

## Finding 11, traced — the request shape that never answers

Finding 11 had been open since 2026-09-12: `run_apex_tests` for a class that does not exist
answered nothing within the client's 60-second timeout, twice, on a freshly created scratch org
with no Apex in it, and 783 ms every time after a class was deployed. It did not reproduce
afterwards, so no cause was established and the finding was left open rather than closed.

It reproduces every time on a fresh org. Measured on 2026-09-19 against a scratch org created
that morning, always asking for `NoSuchTestClass`, a class that does not exist:

| What made the call                                                | Result                                    |
| ----------------------------------------------------------------- | ----------------------------------------- |
| this server, three attempts, 180 s client timeout                 | no answer at all, 180 s every time        |
| `org_limits` then `list_apex_classes`, same server, same org      | 0.9 s and 0.1 s                           |
| `sf apex run test --class-names NoSuchTestClass`                  | refused in 11.3 s, most of it CLI startup |
| `@salesforce/core` and jsforce directly, `tests: [{ className }]` | refused in 0.2 s, `INVALID_INPUT`         |
| the same call, comma-separated `classNames` string                | never answered; still open at 150 s       |

So it is not the org, not authentication, not the libraries and not this server's polling: the
Tooling API's `runTestsAsynchronous` does not answer when a class name that does not exist
arrives as its comma-separated `classNames` form, and refuses the same name in about a second
when it arrives as `tests: [{ className }]`. This server sent the first form.

`buildEnqueueRequest` now sends the second. The call that hung three times for 180 s answers in
0.2 s with `NOT_FOUND … This class name's value is invalid: NoSuchTestClass`, and
`writeTools.test.ts` asserts the comma-separated form cannot come back.

## Findings

| #   | Found by    | Finding                                                                                                                                                                                              | Severity                                                    | Fixed                                                  | Where                                                                                               | Test that now catches it                                                                              |
| --- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | A           | Unknown object in `describe_object` rendered as `UPSTREAM_ERROR` telling the model to retry                                                                                                          | High — sends a model in circles                             | Yes                                                    | `classifyOrgError` in `src/errors.ts`; `toSfMcpError` uses it                                       | `errors.test.ts` "classifyOrgError"; `mutatingTools.test.ts` "renders an unknown object as NOT_FOUND" |
| 2   | D           | Malformed deploy id rendered the same way; the SOAP path carries the code as `sf:MALFORMED_ID` or only in the message                                                                                | Medium                                                      | Yes                                                    | `bareCode`, message-prefix rule in `src/errors.ts`                                                  | `errors.test.ts` prefix and `sf:` cases                                                               |
| 3   | A           | Instructions said "none resolved yet" when `--target-org` named an org                                                                                                                               | Medium — first thing a model reads                          | Yes                                                    | `ConfiguredOrg` in `src/server/instructions.ts`; wired in `createServer.ts`                         | `registry.test.ts` "names a configured org"; `server.test.ts` "names the --target-org alias"          |
| 4   | C           | `retrieve_metadata` wrote org content under `<project-dir>/.sf-mcp/`, which was not gitignored                                                                                                       | High — org content one `git add .` from a commit            | Yes                                                    | `.gitignore`; documented in README                                                                  | none (repository hygiene); the location is documented                                                 |
| 5   | A           | Bare `SELECT COUNT()` came back as zero records and a `totalSize`, which reads as "no rows"                                                                                                          | Medium                                                      | Yes                                                    | `isBareCount` in `src/tools/soqlQuery.ts` adds `count`                                              | `tools.test.ts` "soql_query COUNT()"                                                                  |
| 6   | D           | Upsert on a field the org lacks rendered as "retry"                                                                                                                                                  | Medium (same root as 1)                                     | Yes                                                    | as 1                                                                                                | `mutatingTools.test.ts` "renders a field the org does not have as INVALID_ARGUMENT"                   |
| 7   | B           | A missing local `sourcePath` rendered as "the org rejected the request"                                                                                                                              | Medium — wrong place to look                                | Yes                                                    | `LOCAL_PATH_NOT_FOUND` pattern in `src/errors.ts`                                                   | `errors.test.ts` "sends a missing local path to --project-dir"                                        |
| 8   | B           | Missing test class rendered as "retry"                                                                                                                                                               | Medium (same root as 1)                                     | Yes                                                    | as 1 (`INVALID_INPUT`)                                                                              | `errors.test.ts` "Invalid ID or name"                                                                 |
| 9   | C           | `explain_flow`: flows with `<startElementReference>` were all-unreachable, and any join was labelled a loop                                                                                          | High — wrong explanation of a flow                          | Yes                                                    | `src/flow/parse.ts` (`extractStartTarget`), `src/flow/explain.ts` (DFS back edges)                  | `flow.test.ts` "starts from <startElementReference>", "does not call a join a loop"                   |
| 10  | B           | An error with an empty message rendered as `… failed the request: ` and nothing                                                                                                                      | Low                                                         | Yes                                                    | `classifyOrgError` fallback detail                                                                  | `errors.test.ts` "never renders an empty detail"                                                      |
| 11  | B           | `run_apex_tests` on a missing class did not answer within 60 s, twice, before any Apex existed; 783 ms every time after. Traced 2026-09-19 to the comma-separated `classNames` request shape         | Medium — an agent stuck; **cause established**              | Yes, on 2026-09-19: the request names a tests array    | `buildEnqueueRequest` sends `tests: [{ className }]` rather than a `classNames` string              | `writeTools.test.ts` "names classes as a tests array, never as a comma-separated classNames string"   |
| 12  | tests       | A Tier 2 plan too large for the budget was issued a confirmation token before the runtime refused it                                                                                                 | Low — the token was never delivered                         | Yes                                                    | `assertPlanFits` in `src/tools/writeRuntime.ts`                                                     | `mutatingTools.test.ts` "refuses a plan that does not fit … nothing issued"                           |
| 13  | tests       | An array-shaped execute-anonymous response was treated as a result object                                                                                                                            | Low                                                         | Yes                                                    | `normalizeExecuteAnonymous` in `src/salesforce/anonymousApex.ts`                                    | `anonymousApex.test.ts` "refuses a response that is not an object"                                    |
| —   | A           | The README install block named an npm package that belongs to another project                                                                                                                        | Blocking for publish                                        | Yes                                                    | package renamed `sf-mcp-server`; README, DESIGN §16 Q2                                              | — (`npm view sf-mcp-server` returned 404 on 2026-09-11)                                               |
| 14  | R5 #1       | On Windows, `npx -y sf-mcp-server@0.1.0` spawned by an MCP client failed once with `'sf-mcp' is not recognized`; the Node and npm versions were not recorded, and it has not been reproduced         | **High** when it happens — how often it occurs is not known | No — not reproduced, and 0.1.3 is not proven to fix it | — (cause not identified; see the launch check above)                                                | — (`packaging.test.ts` checks which bin npx runs, not this failure)                                   |
| 18  | R5 #1       | The first `npx` launch takes 96.9 s (378 packages) against the MCP SDK's 60 s startup timeout, so every new user's first client launch times out; 5.2 s warm                                         | **High** — the first impression is a timeout                | Documented, not fixed                                  | README "First launch": warm the cache once, or install globally                                     | — (measured, not asserted)                                                                            |
| 19  | reading npm | 0.1.1's alias did not change what npx runs: npm's `getBinFromManifest` returns the first bin key when all bins point at one file, so npx still ran `sf-mcp`. Whether it caused finding 14 is unknown | Not established — no failure has been traced to it          | Yes, in 0.1.3                                          | single bin; rule read from npm's source; no run of 0.1.1 or 0.1.2 has failed                        | `packaging.test.ts` "would not resolve to the package name if a bin aliased the same file"            |
| 15  | R5 #4       | `attributes` objects survived on relationship parents and subquery rows                                                                                                                              | Low — wasted tokens on every such row                       | Yes                                                    | `stripAttributes` recurses in `src/salesforce/query.ts`                                             | `tools.test.ts` "removes attributes from relationship objects and subquery rows"                      |
| 16  | R5 #5       | A datetime bind was quoted, which the org refuses for date and datetime fields                                                                                                                       | High — the common "since when" query cannot be written      | Yes                                                    | `SOQL_DATE_LITERAL` in `src/soql/guard.ts`: an exact ISO-8601 date or datetime bind is written bare | `soqlGuard.test.ts` "writes an ISO-8601 date or datetime bind bare"                                   |
| 17  | R5 #14      | An unparseable `modifiedSince` was silently ignored, listing every component as if it matched                                                                                                        | Medium — a filter that is not a filter                      | Yes                                                    | `assertTimestamp` in `src/tools/listMetadata.ts`, before any org call                               | `tools.test.ts` "refuses a modifiedSince that is not a timestamp"                                     |

Observations that are not bugs, recorded so nobody re-discovers them:

- `sf plugins link .` prints "sf-mcp is a linked ESM module and cannot be auto-transpiled";
  it is the CLI's standard notice for linked plugins and the built `dist/` is what runs.
- `npm pack --dry-run` ships `dist/`, `README.md`, `LICENSE` and `package.json`, and nothing
  else — no fixtures, no probe scripts, no org files. It does not ship `oclif.manifest.json`,
  which the CLI regenerates on install.
- A `fetch`-based forged-`Host` test is not a test; see ORG-VALIDATION.md.
