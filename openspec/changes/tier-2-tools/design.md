## Context

The confirmation machinery in `src/safety/writeGate.ts` shipped with nothing behind it. This
change is the first code to use it, and building against it exposed a defect that could not
be seen while nothing called it — see **Decision 1**.

The relevant existing structure: `OrgConnection` (reads, held by every tool body) is a
separate interface from `OrgWriteConnection` (side effects, reachable only through
`WriteOrgProvider`, which is not a member of `OrgProvider`). `defineWriteTool` in
`src/tools/writeRuntime.ts` wraps `defineTool` and applies the gates in a fixed order. See
`openspec/project.md` for the rest.

## Goals / Non-Goals

**Goals**

- A Tier 2 execution is reachable only through a code path that has already verified a
  confirmation token — enforced by the shape of the spec type, not by ordering discipline.
- The Tier 0 tools remain structurally unable to name the two new write members.
- A preview is either complete or refused.

**Non-Goals**

- Relationship-traversal upserts (`{"Account": {"Ext_Id__c": "x"}}`). Rejected in this change
  — see Decision 6.
- Enumerating the individual child records a cascade delete would remove. Named
  relationships, not rows: enumerating rows is unbounded and would need a query per child
  relationship.
- Hard delete / `purgeOnDelete`. Not offered at all.

## Decisions

### 1. The shipped expiry check can never fire, and is replaced

`verifyConfirmation` compares `Date.parse(currentPlan.expiresAt) <= now`, where `currentPlan`
is the plan **recomputed at confirmation time**. `createChangePlan` sets
`expiresAt = now + 5 minutes`, so the recomputed plan's expiry is always five minutes in the
future and the check is dead. The token itself carries no timestamp — `expiresAt` is excluded
from the hash — so nothing in the shipped design could enforce expiry.

Two candidate fixes:

- **(a) Stateless.** Make the token `<issuedAtMs>.<hash>` and fold `issuedAt` into the hash.
  Expiry becomes checkable from the token alone. Does not give single-use: a token remains
  replayable for its whole five minutes.
- **(b) Stateful.** A per-process registry records each issued token with the org id it was
  issued for and its expiry, and consumes it on use.

**Chosen: (b).** The requirement is that a token "must not be replayable", which (a) cannot
give. (b) gives expiry, single-use and — the reason it is clearly better — an org-binding
error that can name _both_ orgs, because the registry remembers which org the token was
issued for. Under (a) a cross-org attempt is indistinguishable from any other hash mismatch.

The registry is per process, bounded, prunes on write, and holds only `{orgId18, kind,
expiresAt}` — no plan, no arguments, no org data. `computeConfirmationToken` is unchanged, so
the hash remains the statement "this exact set of effects was approved" and the process nonce
still means tokens do not survive a restart.

### 2. The token is burned before the plan is compared

Order at confirmation: recompute plan → `consume` the token (existence, expiry, org) →
compare hashes → execute.

Consuming before comparing means a mismatched confirmation also destroys the token. The
alternative — check non-destructively, compare, then burn — leaves a live token after a
failed attempt, which is a retry loop against a plan the caller is guessing at. A caller
whose plan no longer matches must re-preview, which is what `CONFIRMATION_MISMATCH` already
tells them to do.

### 3. `defineConfirmedTool` makes execution unreachable without confirmation

A Tier 2 tool is declared as three functions rather than one body:

```ts
plan(input): Promise<PlanDraft>          // reads only
preview(input, plan): ToolOutcome        // renders phase one
execute(input, plan): Promise<ToolOutcome>  // phase two
```

`defineConfirmedTool` is the only caller of `execute`, and it calls it only after the token
verified. A tool cannot execute early because it has nowhere to put the code that would.
This mirrors why `ValidationDeployOptions.checkOnly` is the literal type `true`: a comment
saying "confirm first" does not fail builds.

`plan` receives the read connection and the write connection is opened only on the execute
path — a preview never opens one.

### 4. `--allow-mutating` rather than reusing `--allow-write`

`flagForTier` currently returns `--allow-write` for both Tier 1 and Tier 2. Tier 2 gets its
own flag, dependent on `--allow-write`, matching the existing `--allow-production-write`
pattern: an operator who wants a validation-only agent should not get anonymous Apex with it.

Named for the tier (`SafetyTier.Mutating`, `tierName()` → `"mutating"`) so the flag, the enum
and the error text all say the same word.

### 5. The DML cap is 200 because that is the API's atomicity boundary

`jsforce`'s `MAX_DML_COUNT` is 200: at or below it, an array DML goes to
`/composite/sobjects` with `allOrNone`, which is one atomic call. Above it, jsforce either
errors or — with `allowRecursive` — splits into several calls, and a split with `allOrNone`
per chunk can leave earlier chunks applied. **`allowRecursive` is never set.**

So the cap is not a taste judgement about response size; it is the largest number of records
that can be applied without the possibility of a partial apply. The number is stated in the
tool description and in the refusal.

Separately, the _preview_ must fit the response budget, and a 200-record plan usually will
not at the 6,000-token default. That is handled by refusal rather than by a lower cap: the
plan outcome is emitted as an indivisible `data` blob (no `items`/`withItems`), so
`finalizeEnvelope` refuses it with `RESULT_TOO_LARGE` instead of shedding effects. Two
different limits, two different failures, both explicit.

### 6. The preview queries the org, and that is what makes confirmation meaningful

For `update`, `delete` and `upsert` the plan is built from a real read of the affected
records (one SOQL call, ids or external ids in an `IN` list). This buys three things:

1. An update effect can say `Amount: 100 → 500` instead of `Amount = 500`.
2. A missing record is caught at preview with `NOT_FOUND` instead of failing the whole atomic
   call later.
3. Because current values are inside the hashed plan, a record that changes underneath the
   caller invalidates the confirmation. That is a correctness property that falls out for
   free, and it is the strongest argument for querying at all.

The query is built with `escapeSoqlString` (the same function the SOQL guard uses for binds)
and identifiers are checked against `^[A-Za-z][A-Za-z0-9_]*$`, so object and field names
cannot carry SOQL. Field values are restricted to primitives, which also removes the nested
relationship-traversal upsert from scope — an operation whose effect is genuinely harder to
state, and one nobody has asked for.

### 7. Anonymous Apex: 10,000-character body, opt-in log tail

The body cap follows from the plan containing the body verbatim: at the estimator's 3.4 bytes
per token, 10,000 ASCII characters count as 2,942 tokens, which leaves room for the plan, the
envelope and the effects inside the 6,000 default budget. That is the estimator's figure, not a
measured one. Anything larger is a class, and the description says to deploy it and use
`deploy_validate`.

The debug log is off by default because it is the single largest unbounded blob the org will
hand back. When requested it is returned as a **tail** — the exception and the last
`System.debug` output are at the end — capped to what the budget allows, with the dropped
byte count stated. There is no cursor, for the same reason `deploy_validate` has none:
calling the tool again would run the code again.

`@salesforce/apex-node`'s `ExecuteService` is used (Q3: keep the dependency). It returns
`{compiled, success, logs?, diagnostic?}` and, unlike the bare Tooling endpoint, gives the
log at all.

### 8. Stack traces are reduced, following `deploy.ts`

An Apex stack trace is many frames of `Class.Foo.bar: line 12, column 1`. The result keeps
class, method and line and drops the rest, with a frame cap — the same reduction and the same
reason as the deploy failure list: budget spent on frames is budget not spent on the message.

## Risks / Trade-offs

- **Burning a token on mismatch could frustrate a legitimate caller** whose org changed under
  them → they re-preview, which is the correct response and is what the error says to do.
- **The preview query costs an API call before anything is confirmed** → it is one call, it is
  a read, and it is what makes the preview honest. `apiCalls` reports it.
- **Querying current values means a busy object invalidates confirmations often** → correct
  behaviour, and the error distinguishes "the plan changed" from "the token expired".
- **The 200 cap will feel low to someone loading data** → they should not be loading data
  through an agent's context window. The description points at Bulk API / `sf data import`.
- **Changing the confirmation token contract breaks the existing `safety.test.ts` expectations**
  → those tests assert the behaviour of the defect in Decision 1; they are updated, and the
  reason is recorded in the commit body.
- **`ExecuteService` needs a `@salesforce/core` `Connection`** → it is constructed inside the
  adapter, which already holds one. Nothing above the seam learns about it.
