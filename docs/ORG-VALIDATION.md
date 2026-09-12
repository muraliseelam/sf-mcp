# Real-org validation

`sf-mcp` at the working tree of 2026-09-12, driven over a real MCP handshake against a
scratch org created for the purpose, plus read-only calls against two of the author's Dev
Hubs. Everything quoted below is pasted from the probe output; nothing is reconstructed from
what the documentation says should appear. Org ids, usernames and instance URLs are redacted
in this file and nowhere else were they written down.

Before this run, every behavioural claim in this repository rested on
`test/fixtures/fakeOrgProvider.ts`. The adapter that talks to `@salesforce/core`, `jsforce`
and `source-deploy-retrieve` (`src/salesforce/salesforceOrgProvider.ts`) had never executed.
This document is the first evidence that it does what the fake said it would — and the list
of places where it did not, each of which is now fixed and covered by a unit test
([USER-TESTING.md](USER-TESTING.md) has the findings table).

## Safety rules the run followed

1. **A disposable scratch org, created for this and nothing else.** Alias `sfmcp-val`, made
   from the `pbo` Dev Hub on 2026-09-12 with a seven-day life. No pre-existing scratch org
   was touched.
2. **Writes only to that org.** Every Tier 1 and Tier 2 call was made against `sfmcp-val`.
   The two Dev Hubs used (`orgfarm-dev`, `pbo`) received read-only calls, plus write
   _attempts_ that the server is designed to refuse before it opens a write connection —
   which is the thing being tested.
3. **`--allow-production-write` was never passed.** Not once, in any command.
4. **No token reaches a file.** The probe scripts scrub the `00D…!…` access-token pattern
   from everything they print, `sf org display` output was filtered before reading, and
   `sf org list --json` was never run.
5. **Org identifiers are redacted here.** The scratch org's 18-character id, its generated
   username and its instance URL appear in this document as `<scratch-org-id>`,
   `<scratch-user>` and `<scratch-instance>`.

## Setup

```bash
# 1. A scratch org of its own (Developer edition, no features).
sf org create scratch --target-dev-hub pbo --alias sfmcp-val --duration-days 7 \
  --definition-file scratch-def.json --wait 15

# 2. Build the server.
npm run build

# 3. Drive it the way a client would: a stdio MCP handshake against dist/bin/sf-mcp.js.
node scripts/org-probe.mjs list --org sfmcp-val
```

`scripts/org-probe.mjs` and `scripts/http-probe.mjs` are the exact scripts used. They spawn
the built server, complete the MCP handshake with the official SDK client, call tools, and
print each result with its byte size and wall time. They are not tests: they contact a real
org and are excluded from `npm test`.

Two small fixtures were deployed to the scratch org with `sf project deploy start` so the
Tier 1 tools had something to act on: an Apex class `ProbeService`, a test class
`ProbeServiceTest` with one deliberately failing method, and an autolaunched Flow
`Probe_Account_Tagger`. For the large-data cases, 50,000 `Account` rows were inserted with
`execute_anonymous_apex` itself, five blocks of 10,000.

## Handshake

```
# server: node dist/bin/sf-mcp.js --target-org sfmcp-val
# handshake ok in 3333 ms
# serverVersion: {"name":"sf-mcp","version":"0.1.0"}

## instructions
Org: "sfmcp-val", as configured with --target-org. It has not been contacted yet, so whether it is production is decided on the first tool call.
Read-only tools are enabled. Not registered (side-effecting): deploy_validate, run_apex_tests — restart with --allow-write. Not registered (mutating): dml_records, execute_anonymous_apex — restart with --allow-write --allow-mutating.
Every list is one bounded page (~6000 tokens); narrow your filter before you page, and check meta.truncation on every result.

## tools/list (9)
- soql_query
- describe_object
- list_metadata
- retrieve_metadata
- diff_orgs
- list_apex_classes
- explain_flow
- org_limits
- get_deploy_status

## resources/list (3)
- org://limits
- org://deploy-history
- org://coverage
```

Handshake times over the session, node binary direct: 3,333 ms on the first run and between
1,032 ms and 2,542 ms on the seven later runs. Through the Salesforce CLI plugin
(`sf mcp start`, after `sf plugins link .`): 5,117 ms, the CLI's own startup on top. The
first line of the instructions is a change made during this run — see finding 3 in
[USER-TESTING.md](USER-TESTING.md).

`tools/list` under `--allow-write` returned eleven names and under
`--allow-write --allow-mutating` all thirteen; the same over streamable HTTP.

## Tier 0, against the scratch org

| Call                                                                   | Result                                                                    | Bytes  | ms    | API calls |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------ | ----- | --------- |
| `org_limits {}`                                                        | 73 limits                                                                 | 7,072  | 1,080 | 1         |
| `org_limits {filter:"Api"}`                                            | filtered list                                                             | 1,420  | 520   | 1         |
| `soql_query` `SELECT Id, Name FROM Account LIMIT 5` (before the load)  | 1 row (the stock sample account)                                          | 414    | 182   | 1         |
| `soql_query` `SELECT COUNT() FROM User`                                | `totalSize: 7`                                                            | 346    | 145   | 1         |
| `soql_query` 4 wide columns, **50,001 rows offered**                   | 55 rows, cursor, `withheld: 49946, reason: token-budget`                  | 19,571 | 745   | 1         |
| same, page 2 via cursor                                                | 54 rows, `returnedSoFar: 109`                                             | 19,467 | 357   | 1         |
| `soql_query` `SELECT Id FROM Account`, 50,001 offered                  | 200 rows, `reason: row-cap`                                               | 6,385  | 664   | 1         |
| same with `maxRows: 2000`                                              | rows to the budget, cursor                                                | 19,562 | 624   | 1         |
| `soql_query` `SELECT COUNT() FROM Account WHERE BillingState = :state` | `count: 12500` (field added during this run)                              | 305    | 770   | 1         |
| `describe_object {object:"Account"}`                                   | 59 fields, ranked                                                         | 4,981  | 1,012 | 1         |
| same with `fieldFilter:"Billing"`                                      | 9 fields                                                                  | 1,339  | 592   | 1         |
| same at `--max-response-tokens 1000`                                   | fits                                                                      | 2,908  | 690   | 1         |
| `list_metadata {types:["ApexClass","CustomObject"]}`                   | page + cursor                                                             | 19,620 | 286   | 1         |
| `list_metadata` 4 types, 505 matching                                  | 144 returned, `withheld: 361, reason: component-cap`, cursor              | 19,584 | 676   | 1         |
| `list_apex_classes {includeBodyStats:true}`                            | 2 classes with lengths                                                    | 556    | 512   | 1         |
| `retrieve_metadata` ProbeService, files mode                           | 2 paths under `<project-dir>/.sf-mcp/retrieved/`                          | 698    | 866   | 1         |
| same, `asFiles:false`                                                  | inline content                                                            | 904    | 810   | 1         |
| `retrieve_metadata` a class that does not exist                        | `missing: [{…reason:"The org did not return this component."}]`, no error | 382    | 783   | 1         |
| `explain_flow` Probe_Account_Tagger                                    | 3 numbered steps                                                          | 1,069  | 1,811 | 1         |
| `explain_flow` sfdc_default_ReportExport_Protection_Flow               | 3 steps, all reachable **after finding 9 was fixed**                      | 1,206  | 3,125 | 1         |
| `get_deploy_status` of the validation below                            | failures first: 1 test failure, 0 component errors                        | 798    | 539   | 1         |
| `diff_orgs` sfmcp-val → orgfarm-dev, presence, ApexClass + Flow        | differences listed by status                                              | 3,138  | 1,198 | 2         |
| resource `org://limits`                                                | pretty-printed limits                                                     | 4,471  | 9     | cached    |
| resource `org://coverage` after the test run                           | `orgWidePercent: 100`, 1 class                                            | 210    | 232   |           |
| resource `org://deploy-history`                                        | 3 deploys, newest first, `validationOnly` flagged                         | 978    | 148   |           |

The 50,001-row query is the README's headline claim, and it held on a real org: 19.6 KB
back, the caller told exactly how many rows were withheld, and a cursor that produced the
next 54 rows for one more API call. Every byte figure above is under the 6,000-token default
at the estimator's 3.4 bytes per token (20,400 bytes).

The first `soql_query` page against 50,001 rows, verbatim apart from redaction:

```
## soql_query {"soql":"SELECT Id, Name, BillingState, Description FROM Account"}
# isError=false bytes=19571 ms=745
{"data":{"records":[{"Id":"001cf00001D89fdAAB","Name":"Sample Account for Entitlements","BillingState":null,"Description":null},{"Id":"001cf00001D8ATsAAN","Name":"Load batch 1 row 0","BillingState":"CA","Description":"sf-mcp large-org validation data, batch 1, row 0. xxxx…"}, … 53 more …],"totalSize":50001,"returnedSoFar":55},"meta":{"org":{"alias":"sfmcp-val","username":"<scratch-user>","instanceUrl":"https://<scratch-instance>","isProduction":false,"assumedProduction":false},"truncation":{"returned":55,"withheld":49946,"reason":"token-budget","cursor":"eyJ2…","hint":"49946 of 50001 rows were withheld to stay within the response budget. Narrowing is usually the better answer: add a WHERE clause, or select fewer fields — wide rows are what exhausted the budget. Otherwise pass this cursor to fetch the next page."},"apiCalls":1}}
```

Hostile input, all refused before or by the org, none with a stack trace:

```
## soql_query {"soql":"DELETE FROM Account"}
SOQL_REJECTED: The query must begin with SELECT; it begins with "DELETE" at character 0.

## soql_query {"soql":"SELECT Id FROM Account WHERE Name = 'x' FOR UPDATE"}
SOQL_REJECTED: "FOR UPDATE" is not allowed (at character 40). FOR UPDATE takes row locks …

## describe_object {"object":"NoSuchObject__c"}
NOT_FOUND: The org has no such thing (NOT_FOUND): The requested resource does not exist
Remediation: Names are API names and are case-sensitive. describe_object lists an object and its fields, list_metadata lists components by type, list_apex_classes lists classes, and soql_query finds record ids.

## soql_query {"soql":"SELECT Id FROM Account","targetOrg":"no-such-alias"}
ORG_NOT_FOUND: No authenticated org matches "no-such-alias". Known orgs: … This is not falling back to the default org, because a typo'd alias must not silently redirect to a different org.

## get_deploy_status {"deployId":"0Af000000000000AAA"}
INVALID_ARGUMENT: The org rejected the request as malformed (MALFORMED_ID): MALFORMED_ID: malformed id 0Af000000000000AAA

## soql_query {"soql":"SELECT Id FROM Account","cursor":"eyJ2IjoxLCJrIjoic29xbCJ9tampered"}
CURSOR_INVALID: This cursor does not decode to JSON.
```

The `describe_object` and `get_deploy_status` lines are what they say **after** findings 1
and 2 were fixed; before, both were `UPSTREAM_ERROR` with "check the org is reachable, then
retry".

## Tier 1, against the scratch org, `--allow-write`

```
## deploy_validate {"sourcePath":"force-app","wait":90}
# isError=false bytes=1040 ms=2080
{"data":{"deployId":"0Afcf00000BZzqKCAT","status":"Succeeded","done":true,"success":true,"componentsTotal":2,"componentsDeployed":2,"componentErrors":0,"testsTotal":0,…,"checkOnly":true,…,"nextStep":"The validation passed. Nothing was deployed — run your real deploy separately when you are ready."},"meta":{…,"apiCalls":2}}

## deploy_validate {"sourcePath":"force-app","testLevel":"RunSpecifiedTests","runTests":["ProbeServiceTest"],"wait":120}
# isError=false bytes=1320 ms=1979
{"data":{"deployId":"0Afcf00000Ba6TaCAJ","status":"Failed",…,"testsTotal":3,"testsCompleted":2,"testErrors":1,…,"checkOnly":true,…,"failures":[{"kind":"test","className":"ProbeServiceTest","methodName":"failsOnPurpose","message":"System.AssertException: Assertion Failed: deliberate failure for sf-mcp validation: Expected: wrong, Actual: Hello, Ada"}],"failureCount":1,"nextStep":"The validation failed. Fix the listed failures, then validate again. Call get_deploy_status with deployId \"0Afcf00000Ba6TaCAJ\" for the full failure list."},…}

## deploy_validate {"sourcePath":"../../../../Windows"}
PATH_OUTSIDE_PROJECT: sourcePath "../../../../Windows" resolves to "C:\Windows", which is outside the project directory "…\sfmcp-probe-project". This server only reads and writes inside that directory.

## run_apex_tests {"classNames":["ProbeServiceTest"],"wait":90}
# isError=false bytes=986 ms=2153
{"data":{"testRunId":"707cf00001EDVGr","status":"Completed","done":true,"classesEnqueued":1,"classesCompleted":1,"methodsEnqueued":3,"methodsCompleted":3,"methodsFailed":1,"methodsPassed":2,…,"failures":[{"className":"ProbeServiceTest","methodName":"failsOnPurpose","outcome":"Fail","message":"System.AssertException: …"}],"failureCount":1,"nextStep":"1 of 3 test method(s) failed. Fix them and run the same classes again — the passing 2 are reported as a count only, deliberately."},"meta":{…,"apiCalls":3}}

## run_apex_tests {"classNames":["ProbeServiceTest"]}
# isError=false bytes=635 ms=780
{"data":{"testRunId":"707cf00001ECa20","enqueued":true,"status":"Queued","done":false,…,"nextStep":"The run is queued. Call run_apex_tests again with testRunId \"707cf00001ECa20\" and nothing else to read the result — that enqueues nothing. …"},…}

## run_apex_tests {"classNames":["NoSuchTestClass"]}
NOT_FOUND: The org has no such thing (INVALID_INPUT): Invalid ID or name: NoSuchTestClass
```

Both deploys appear in `org://deploy-history` with `validationOnly: true`; the third entry
there is the real `sf project deploy start` that put the fixtures in, with
`validationOnly: false`. `deploy_validate` never produced one of those.

## Tier 2, against the scratch org, `--allow-write --allow-mutating`

Preview, confirm, replay:

```
## execute_anonymous_apex {"apexCode":"System.debug('sf-mcp probe');","includeDebugLog":true}
# isError=false bytes=1611 ms=676
{"data":{"executed":false,"plan":{"kind":"anonymous-apex","targetOrg":{"alias":"sfmcp-val","orgId18":"<scratch-org-id>","isProduction":false},"summary":"run 29 characters of anonymous Apex against \"sfmcp-val\", returning the debug log","effects":[{"verb":"execute","target":"AnonymousBlock","detail":"System.debug('sf-mcp probe');"}],"reversible":false,"requiresProductionFlag":false,"confirmationToken":"b4cc7147…","expiresAt":"2026-09-12T05:23:20.065Z"},"unknowns":[… 4 entries …],"nextStep":"Nothing has run. Show the code in plan.effects[0].detail to the user, and only if they approve it, call again with the same apexCode and this confirmationToken."},…}

## execute_anonymous_apex {… same, "confirmationToken":"b4cc7147…"}
# isError=false bytes=1719 ms=183
{"data":{"executed":true,"compiled":true,"succeeded":true,"nextStep":"The block compiled and ran to completion. Anything it changed is committed.","debugLog":"67.0 APEX_CODE,DEBUG;APEX_PROFILING,INFO\nExecute Anonymous: System.debug('sf-mcp probe');\n…|USER_DEBUG|[1]|DEBUG|sf-mcp probe\n…","debugLogComplete":true},…}

## execute_anonymous_apex {… same token a third time}
# isError=true bytes=293 ms=2
CONFIRMATION_MISMATCH: This confirmation token has already been used. A token is valid for exactly one call, so that an approval cannot be replayed. Nothing has been executed by this call.
```

Compile failure and runtime failure are reported as different things:

```
## execute_anonymous_apex {"apexCode":"System.debug(1", …confirmationToken}
{"data":{"executed":true,"compiled":false,"succeeded":false,"compileProblem":"Unexpected token '('.","nextStep":"The block did not compile, so nothing ran and the org is unchanged. Fix the syntax and call again — you will need a fresh confirmation token, because the code you are confirming has changed."},…}

## execute_anonymous_apex {"apexCode":"Integer i = 1 / 0;", …confirmationToken}
{"data":{"executed":true,"compiled":true,"succeeded":false,"exceptionMessage":"System.MathException: Divide by 0","stackFrames":["AnonymousBlock: line 1"],"nextStep":"The block compiled and then threw, so it ran and may have had partial effect — …"},…}
```

Expiry, on the real clock:

```
# previewed at 2026-09-12T05:37:04.701Z, expiresAt 2026-09-12T05:42:04.696Z
# confirmed at 2026-09-12T05:42:25.391Z isError=true
CONFIRMATION_EXPIRED: This confirmation expired at 2026-09-12T05:42:04.696Z. Plans are valid for 5 minutes, so that an approval cannot be applied to an org that has since changed. Nothing has been executed.
```

Cross-org, previewed against the scratch org and presented against the `pbo` Dev Hub, which
is not production-classified, so the production gate did not get there first:

```
# previewed against sfmcp-val
# confirmed against pbo: isError=true
CONFIRMATION_MISMATCH: This confirmation was issued for org "sfmcp-val" (<scratch-org-id>) but was presented against "pbo" (<devhub-org-id>). A plan approved for one org is never valid for another. Nothing has been executed.
# then against sfmcp-val with the same token: isError=true
CONFIRMATION_MISMATCH: This confirmation token has already been used. …
```

The DML lifecycle — insert two, update one, a rejected update, an upsert on a field the org
does not have, delete both, replay the delete:

```
## dml_records {"operation":"insert","sobject":"Account","records":[{"Name":"sf-mcp probe A"},{"Name":"sf-mcp probe B"}]}
# isError=false bytes=1374 ms=768      (preview: 2 create effects, no query issued)
## … confirmationToken
# isError=false bytes=698 ms=393
{"data":{"applied":true,"operation":"insert","sobject":"Account","recordCount":2,"nextStep":"Applied: 2 Account record(s) were created. This has already happened — do NOT call this tool again with the same arguments, or it will apply a second time. …","ids":["001cf00001D8EKUAA3","001cf00001D8EKVAA3"],"idCount":2},"meta":{…,"apiCalls":1}}

## dml_records {"operation":"update",…,"records":[{"Id":"001cf00001D8EKUAA3","Name":"sf-mcp probe A (updated)","Industry":"Technology"}]}
# isError=false bytes=1392 ms=129
…"effects":[{"verb":"update","target":"Account:001cf00001D8EKUAA3","detail":"Name: \"sf-mcp probe A\" → \"sf-mcp probe A (updated)\"; Industry: null → \"Technology\""}]…
## … confirmationToken
{"data":{"applied":true,…,"ids":["001cf00001D8EKUAA3"],"idCount":1},"meta":{…,"apiCalls":2}}

## dml_records {"operation":"update",…,"records":[{"Id":"001cf00001D8EKVAA3","NumberOfEmployees":"not a number"}]}  … confirmationToken
{"data":{"applied":false,…,"nextStep":"Nothing was applied — this call is all-or-nothing, so the 1 record(s) are unchanged. …","failures":[{"index":0,"statusCode":"JSON_PARSER_ERROR","message":"Cannot deserialize instance of int from VALUE_STRING value not a number …","id":"001cf00001D8EKVAA3"}],"failureCount":1},…}

## dml_records {"operation":"upsert","sobject":"Account","externalIdField":"External_Id__c",…}
INVALID_ARGUMENT: The org rejected the request as malformed (INVALID_FIELD): … No such column 'External_Id__c' on entity 'Account'. …
Remediation: Fix the argument the org named and call again. describe_object gives the API name and type of every field; record ids are 15 or 18 characters.

## dml_records {"operation":"delete","sobject":"Account","records":[{"Id":"001cf00001D8EKUAA3"},{"Id":"001cf00001D8EKVAA3"}]}
# isError=false bytes=2581 ms=1053
…"effects":[{"verb":"delete","target":"Account:001cf00001D8EKUAA3","detail":"Name \"sf-mcp probe A (updated)\", and anything that cascades from it"},…],… "unknowns":[…,"Deleting these records cascade-deletes their children in: …",…]
## … confirmationToken
{"data":{"applied":true,…,"nextStep":"Applied: 2 Account record(s) were deleted and are in the recycle bin. …"},"meta":{…,"apiCalls":3}}
## … the same token again
NOT_FOUND: The org did not return 2 of the 2 Account record(s) named: 001cf00001D8EKUAA3, 001cf00001D8EKVAA3. They may not exist, may already be deleted, or may not be visible to this user. Nothing has been executed.
```

The replayed delete is refused at the preview stage, because the plan is recomputed before
the token is consumed and the records are gone. Either refusal is correct; this one happens
to come first.

The five 10,000-row insert blocks used to load the org took 15,724 ms to 16,420 ms each to
confirm; each preview took about 600 ms.

## The production refusal, against a real production-classified org

The `orgfarm-dev` Dev Hub is classified `isProduction: true` by §8.2 (it is neither a sandbox
nor a trial). Three write attempts, each refused before a write connection was opened; a
read against the same org works:

```
## execute_anonymous_apex {"apexCode":"System.debug(1);"}        (--allow-write --allow-mutating, --target-org orgfarm-dev)
PRODUCTION_WRITE_NOT_ALLOWED: Refusing to write to "orgfarm-dev" (<devhub-org-id>): this org is production, and the server was started without --allow-production-write.
Remediation: Restart the server with --allow-production-write only if writing to production is intended.

## dml_records {"operation":"insert",…}                          → the same refusal, 429 ms
## deploy_validate {"sourcePath":"force-app"}                   → the same refusal, 365 ms

## soql_query {"soql":"SELECT COUNT() FROM Account"}
{"data":{"records":[],"totalSize":13,"returnedSoFar":0,"count":13},"meta":{"org":{"alias":"orgfarm-dev",…,"isProduction":true,"assumedProduction":false},"truncation":null,"apiCalls":1}}
```

`--allow-production-write` was not passed at any point in this validation.

## Startup refusals

```
$ node dist/bin/sf-mcp.js --target-org sfmcp-val --allow-mutating
sf-mcp: --allow-mutating has no effect without --allow-write, so no mutating tool would be registered.
Pass --allow-write as well, or drop --allow-mutating.
exit=2

$ … --allow-production-write                → "has no effect without --allow-write"      exit=2
$ … --max-response-tokens 500               → "must be between 1000 and 50000"           exit=2
$ … --bogus                                 → 'Unknown flag "--bogus".'                  exit=2
```

## HTTP transport

Server started with `--http --port 0 --target-org sfmcp-val`; it printed
`sf-mcp listening on http://127.0.0.1:64176 (streamable HTTP at /mcp, SSE fallback at /sse)`.

| Request                                                           | Status | Body                                                                                                                                                                       |
| ----------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                                           | 200    | plain-text page naming the endpoints and the loopback rule                                                                                                                 |
| `POST /mcp` initialize with `Origin: https://evil.example`        | 403    | `Refusing a request from Origin "https://evil.example": a page on another site must not be able to reach a local server that holds an authenticated Salesforce session. …` |
| `POST /mcp` initialize with `Host: attacker.example` (raw socket) | 403    | `Refusing a request with Host "attacker.example": this server is bound to loopback … which is how a DNS-rebinding attack reaches …`                                        |
| `POST /mcp` initialize with `Host: localhost:<port>`              | 200    | initialize result                                                                                                                                                          |
| `GET /mcp` with no session                                        | 400    | `A GET or DELETE on /mcp needs an mcp-session-id header. Send an initialize request by POST first.`                                                                        |
| SDK `StreamableHTTPClientTransport` handshake                     | ok     | 22 ms; `tools/list` = the nine Tier 0 tools; `soql_query` returned its envelope                                                                                            |

One thing worth knowing if you write your own HTTP probe: Node's `fetch` silently drops a
user-supplied `Host` header, so a forged-Host test through `fetch` returns 200 and proves
nothing. The 403 above was obtained with `node:http`.

## What was not exercised, and why

- **A 900-field object.** The scratch org's `Account` has 59 fields. The 900-field describe
  case in the README is measured against a committed fixture only.
- **`retrieve_metadata` for anything but an Apex class and a Flow.**
- **Content-mode `diff_orgs`.** Presence mode ran across two real orgs; content mode did not.
- **An org whose type cannot be determined** (`assumedProduction: true`). Every org reached
  answered the `Organization` query. That path is unit-tested only.
- **A rate-limited org, an expired session, a permission-restricted user.** None occurred.
  The `classifyOrgError` branches for `INSUFFICIENT_ACCESS*` and `INVALID_SESSION_ID` are
  unit-tested against constructed errors, not observed ones.
- **The SSE fallback transport** (`/sse`, `/messages`). Only streamable HTTP was driven.
- **Windows only.** Every command here ran on Windows 11 with node v24.19.0. Nothing was
  run on macOS or Linux.
- **The token estimator** is still unvalidated against a real tokenizer; every "under the
  budget" statement above is in the estimator's own units.

Two behaviours were observed and **not** explained:

- `run_apex_tests` with a class name that does not exist did not respond within the client's
  60-second timeout on its first two attempts (before any Apex existed in the org), and then
  answered in 783 ms on every attempt after `ProbeServiceTest` had been deployed. A direct
  `runTestsAsynchronous` call through jsforce returned `INVALID_INPUT` in 328 ms. Root cause
  not established; recorded as finding 11 in [USER-TESTING.md](USER-TESTING.md).
- One `org_limits` call against `orgfarm-dev` failed with an error whose message was empty,
  and every later call succeeded. The likely cause is a session refresh on first use. The
  rendering of an empty message was fixed (finding 10); the cause was not reproduced.

## Reproducing

```bash
node scripts/org-probe.mjs list --org <alias>
node scripts/org-probe.mjs read --org <alias>
node scripts/org-probe.mjs read-hostile --org <alias>
node scripts/org-probe.mjs walk --org <alias> --soql "SELECT Id, Name FROM Account" --pages 3
node scripts/org-probe.mjs apex --org <alias> --flags "--allow-write --allow-mutating" --replay --log
node scripts/org-probe.mjs dml --org <alias> --flags "--allow-write --allow-mutating"
node scripts/org-probe.mjs custom --org <alias> --flags "--allow-write" --tool run_apex_tests --args '{"classNames":["ProbeServiceTest"],"wait":90}'
node scripts/http-probe.mjs <alias>
```

Only ever point the `apex` and `dml` scenarios at an org you are prepared to change. The
`dml` scenario creates and deletes two `Account` records; the `apex` scenario runs whatever
`--code` you give it, defaulting to a `System.debug`.

The scratch org used here was left in place, alias `sfmcp-val`, so the run can be repeated
until it expires on 2026-09-19. It holds the 50,001 `Account` rows, the two Apex classes and
the Flow described above.
