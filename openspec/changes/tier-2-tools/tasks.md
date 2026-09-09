## 1. The gate

- [ ] 1.1 Add `--allow-mutating` to `parseConfig`, raising `maxTier` to `SafetyTier.Mutating`, and refuse it without `--allow-write`; verify with unit tests in `test/unit/config.test.ts` covering both flags, the flag alone, and the default
- [ ] 1.2 Make `flagForTier(SafetyTier.Mutating)` return `--allow-mutating` and confirm the server `instructions` name it when Tier 2 tools are withheld; verify with `test/unit/registry.test.ts` and an instructions assertion
- [ ] 1.3 Add `ConfirmationRegistry` to `src/safety/writeGate.ts` (issue, consume, prune, bounded) and a `confirmChangePlan` entry point ordering consume-then-compare; verify with tests for replay, expiry, cross-org and process-nonce isolation
- [ ] 1.4 Update `verifyConfirmation` and `test/unit/safety.test.ts` for the expiry defect described in design.md Decision 1, and record what was wrong in the test's comment; verify the suite states the new contract rather than the old one

## 2. The seam

- [ ] 2.1 Add `executeAnonymousApex` and `runDml` to `OrgWriteConnection` only, with request/result types; verify `npm run typecheck` still rejects naming either from a `ToolContext`-typed file
- [ ] 2.2 Add a compile-fail guard test proving a Tier 0 tool cannot reach the write surface (a `// @ts-expect-error` fixture or an equivalent assertion in `test/unit/types.test.ts`)
- [ ] 2.3 Implement both members in `src/salesforce/salesforceOrgProvider.ts` using `ExecuteService` and jsforce collections DML with `allOrNone: true` and `allowRecursive` unset; verify by reading the built output and the real-org run in a later change
- [ ] 2.4 Extend `test/fixtures/fakeOrgProvider.ts` with both members, their recorded arguments and call counters; verify existing tests still pass

## 3. Pure shaping modules

- [ ] 3.1 Write `src/salesforce/anonymousApex.ts`: normalise a hostile execute-anonymous response, separate compile from runtime failure, reduce stack traces, cap and tail the log; verify with unit tests over null, wrongly-typed and oversized fixtures
- [ ] 3.2 Write `src/salesforce/dml.ts`: validate identifiers and primitive values, build the preview query, diff current against proposed, classify upserts, build effects, normalise the DML response; verify with unit tests including a short result array and a non-array response
- [ ] 3.3 Add a `cascadeChildRelationships` narrowing over a describe result; verify with a fixture describe containing cascading and non-cascading children

## 4. The Tier 2 runtime

- [ ] 4.1 Add `defineConfirmedTool` to `src/tools/writeRuntime.ts` with `plan`/`preview`/`execute`, wiring the registry and making `execute` reachable only after confirmation; verify with a fixture Tier 2 tool that records whether `execute` ran
- [ ] 4.2 Add `confirmationTokenSchema` to `src/tools/common.ts`; verify it appears in both tools' input schemas
- [ ] 4.3 Wire `ConfirmationRegistry` into `WriteToolContext`, `buildServer` and `test/fixtures/harness.ts`; verify a harness test can issue and confirm a token

## 5. `execute_anonymous_apex`

- [ ] 5.1 Implement the tool with the 10,000-character cap, verbatim body in the plan, and opt-in log tail; verify the preview returns a plan and executes nothing
- [ ] 5.2 Tests: absent without `--allow-mutating`; production refused without `--allow-production-write`; compile vs runtime failure distinguished; oversized log tail bounded and labelled; hostile response tolerated; token replay, expiry and cross-org all refused

## 6. `dml_records`

- [ ] 6.1 Implement the tool with the 200-record cap, atomic apply, and org-resolved preview for update, delete and upsert; verify the preview issues exactly one read call and no write call
- [ ] 6.2 Implement the "what this preview cannot know" section including cascade relationships and the describe-failed case; verify with tests over both branches
- [ ] 6.3 Tests: over-cap refused; absent without the flag; production refused; missing record refused at preview with `NOT_FOUND`; changed record invalidates confirmation; nested value refused; hostile short result array refused; oversized plan refused with `RESULT_TOO_LARGE`

## 7. Wiring and documentation

- [ ] 7.1 Register both tools in `src/tools/index.ts` with `TIER_2_TOOL_NAMES`; verify the catalog test asserts the full surface at each tier
- [ ] 7.2 Assert both descriptions against the §9.1 description checklist test; verify the existing description test covers the new tools
- [ ] 7.3 Update README (tool table, flags, safety) and `docs/DESIGN.md` §9.4/§16 Q1 to record that the gap is closed; verify by reading the rendered sections
- [ ] 7.4 Run `npm run format:write` then `npm run check` and report the actual test count

## 8. End-to-end verification

- [ ] 8.1 Verify over a real stdio MCP handshake against `dist/bin/sf-mcp.js` that both tools are absent by default, absent with `--allow-write` alone, and present with `--allow-write --allow-mutating`; delete the probe script afterwards
