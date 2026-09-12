## 1. Preparation

- [x] 1.1 Confirm the Salesforce CLI is authenticated and list the available Dev Hubs; verify `sf org list` shows one of `pbo`, `pbo2`, `orgfarm-dev`, `partner-pbo`
- [x] 1.2 Create a fresh scratch org from the first available Dev Hub with a disposable alias; verify `sf org display` reports it and that its identity is a sandbox
- [x] 1.3 Build the server and confirm `dist/bin/sf-mcp.js` starts and completes an MCP handshake over stdio; verify `tools/list` returns the expected Tier 0 surface

## 2. Tier 0 against the scratch org

- [x] 2.1 Exercise `soql_query`, `describe_object`, `list_metadata`, `retrieve_metadata`, `diff_orgs`, `list_apex_classes`, `explain_flow`, `org_limits`, `get_deploy_status`; verify each returns a well-formed envelope whose `meta.truncation` is coherent
- [x] 2.2 Exercise `org://limits`, `org://deploy-history` and `org://coverage`; verify each returns a payload within budget
- [x] 2.3 Record every response that contradicts a pure module's assumptions; verify each is written down with the actual shape received

## 3. Tier 1 and Tier 2 against the scratch org

- [x] 3.1 Exercise `deploy_validate` against a minimal source directory with `--allow-write`; verify it returns a deploy id and that `get_deploy_status` reads it back
- [x] 3.2 Exercise `run_apex_tests`; verify it returns a test run id and that re-reading it enqueues nothing
- [x] 3.3 Exercise `execute_anonymous_apex` through a full preview and confirmation; verify the preview executes nothing and the confirmation executes exactly once
- [x] 3.4 Exercise `dml_records` through a full preview and confirmation on a disposable record; verify the preview reads current state and the confirmation applies atomically
- [x] 3.5 Verify a replayed token, an expired token and a cross-org token are each refused against the real org

## 4. The production refusal

- [x] 4.1 Point a read tool at a production-classified org and verify it succeeds with `meta.org.isProduction` true
- [x] 4.2 Point a write tool at the same org with `--allow-write` and without `--allow-production-write`; verify it fails with `PRODUCTION_WRITE_NOT_ALLOWED` and that no write reached the org
- [x] 4.3 Confirm `--allow-production-write` was never passed at any point in this change

## 5. Fixes

- [x] 5.1 Fix each real bug first contact exposed, adding a fixture-backed unit test below the seam that would have caught it; verify each new test fails against the old code
- [x] 5.2 Record any spec that turned out to be wrong as an explicit correction rather than a silent deviation; verify the correction names what was believed and what is true

## 6. Write-up and cleanup

- [x] 6.1 Write `docs/ORG-VALIDATION.md` with the safety rules first, then the commands, expected results and failure guidance; verify a reader with their own Dev Hub could follow it
- [x] 6.2 State what was not exercised and why; verify the document does not imply full coverage
- [x] 6.3 Redact every org id, username, instance URL and token from anything committed; verify by searching the diff before committing
- [ ] 6.4 Delete the scratch org; verify `sf org list` no longer shows it, or record the alias if deletion failed
- [ ] 6.5 Delete every probe script; verify the tree is clean and `npm run check` is green

## Outcome (2026-09-12)

Done against scratch org `sfmcp-val` (created from the `pbo` Dev Hub) plus read-only calls
against `orgfarm-dev` and `pbo`; written up in `docs/ORG-VALIDATION.md` and, as findings, in
`docs/USER-TESTING.md`. Deviations from the plan:

- **6.4 not done.** The scratch org was deliberately left in place until it expires on
  2026-09-19, so the run can be repeated. Delete it with `sf org delete scratch -o sfmcp-val`.
- **6.5 done differently.** The probe scripts are kept and committed as `scripts/org-probe.mjs`
  and `scripts/http-probe.mjs`, because a reproducible run is worth more than a clean tree; they
  are outside the package's `files` allowlist and are not tests.
- **4.1 / 4.2** used the `orgfarm-dev` Dev Hub, which §8.2 classifies as production; three
  write tools were refused with `PRODUCTION_WRITE_NOT_ALLOWED` before opening a write
  connection. `--allow-production-write` was never passed.
- **2.1**: `diff_orgs` ran in presence mode between the two orgs; content mode did not run.
