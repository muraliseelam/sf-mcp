# tier-2-tools

## Why

The safety model describes gating for "deploy, DML and anonymous Apex", but no tool in the
server performs any of the three. The two-phase confirmation machinery in
`src/safety/writeGate.ts` was built, tested and shipped with **nothing behind it**, so that
the write path could be reviewed before it was reachable. It has been reviewed. This change
makes it reachable.

Two tools go behind it: `execute_anonymous_apex` and `dml_records`. They are the reason the
gate exists, and they are the point at which an open-source Salesforce tool either earns
trust or loses it.

## What Changes

- **New flag `--allow-mutating`**, which raises the tier ceiling to Tier 2. It requires
  `--allow-write`, exactly as `--allow-production-write` does; without it the two new tools
  are not registered and the server `instructions` name the flag that would register them.
- **`execute_anonymous_apex`** (Tier 2). Compiles and runs an anonymous Apex block. The
  confirmation plan contains the **entire body verbatim** — there is no honest summary of
  arbitrary Apex, so the human approves the code itself. Compile failures and runtime
  failures are reported as distinct outcomes, because the fix for each is different. The
  debug log is not returned unless asked for, and is capped and labelled when it is.
- **`dml_records`** (Tier 2). Insert, update, delete or upsert up to 200 records in **one
  atomic call**. The preview resolves the org's current state for update, delete and upsert,
  so the plan says what each record is now as well as what it would become. An operation
  that cannot be described completely in the preview is refused rather than run.
- **Two-phase confirmation is strengthened.** A token is now single-use, org-bound at
  consumption time with an error that names both orgs, and genuinely expiring. **The shipped
  expiry check could never fire** — see design.md; this change fixes it.
- **The write seam grows two members**, `executeAnonymousApex` and `runDml`, on
  `OrgWriteConnection` only. `OrgConnection` is unchanged, so the nine Tier 0 tools remain
  structurally unable to reach either.

## Capabilities

### New Capabilities

- `write-gating`: how a side-effecting or mutating tool is admitted at all — tier
  registration, production refusal, and the two-phase confirmation contract.
- `anonymous-apex`: the `execute_anonymous_apex` tool.
- `dml-records`: the `dml_records` tool.

### Modified Capabilities

None. No spec exists yet for the behaviour this change touches; `write-gating` records the
existing gate as well as the parts this change adds, because that gate has never been
written down as a contract and the two new tools depend on every clause of it.

## Impact

- `src/config.ts` — the new flag and its dependency on `--allow-write`.
- `src/safety/tiers.ts` — `flagForTier` must distinguish Tier 1 from Tier 2.
- `src/safety/writeGate.ts` — single-use confirmation registry; working expiry.
- `src/salesforce/orgProvider.ts` — two new members on `OrgWriteConnection`.
- `src/salesforce/salesforceOrgProvider.ts` — the adapter for those two members.
- `src/salesforce/anonymousApex.ts`, `src/salesforce/dml.ts` — new pure shaping modules.
- `src/tools/writeRuntime.ts` — `defineConfirmedTool`, the only path to a Tier 2 execution.
- `src/tools/executeAnonymousApex.ts`, `src/tools/dmlRecords.ts` — new tools.
- `src/tools/index.ts`, `src/server/createServer.ts` — catalog and context wiring.
- `test/fixtures/fakeOrgProvider.ts` — the fake grows the same two members and counters.
- `docs/DESIGN.md` §9.4 and §16 Q1 — the gap they describe is closed.
- README — tool table, flags, safety section.
