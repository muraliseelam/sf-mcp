## Context

The adapter under test is thin by design: all decisions live in pure modules that already
have tests. What the adapter can still get wrong is everything the pure modules were told
rather than shown — the actual shape of a jsforce describe, whether `connection.metadata.list`
returns an object or an array for one query, whether `checkDeployStatus` populates
`details.componentFailures` without a second flag, whether `ExecuteService` needs a
`Connection` shaped differently from the one we hold.

See proposal.md for the safety rules. They bound this whole change.

## Goals / Non-Goals

**Goals**

- Run the adapter for the first time and find out what it gets wrong.
- Verify the production refusal against a genuinely production-classified org.
- Leave behind a procedure a stranger can repeat.

**Non-Goals**

- Turning any of this into CI. It needs an org and a Dev Hub; it is a human gate.
- Performance measurement against a real org. The benchmark harness already covers the
  shaping code, and org latency is not this project's number to claim.

## Decisions

### 1. A fresh scratch org, never a reused one

The pre-existing `dev`, `int` and `qa` scratch orgs may be expired, and an expired org fails
in ways that look like adapter bugs. A fresh org from a Dev Hub is the only starting state
that makes a failure attributable.

The org is deleted at the end. If deletion fails, the write-up says so and names the org
alias so a human can finish the job — silently leaving an org allocated against someone's Dev
Hub limit is not acceptable.

### 2. The production refusal is tested against a real production-classified org, read-only

This is the one part of the run that touches an org that is not disposable, and it is
deliberate: a refusal proven against a fixture proves the code, while a refusal proven
against a real org proves the _identity detection_ that the code depends on. Those are
different claims and the second is the one that matters.

The exposure is bounded: the read tool is a query, and the write tool is expected to refuse
before it opens a write connection at all. `--allow-production-write` is never passed, so
even a bug in the refusal path meets a server that has no permission configured.

### 3. Findings are separated into "the adapter was wrong" and "the spec was wrong"

A real response that contradicts a pure module can mean either. The write-up distinguishes
them, because a spec that was wrong needs a spec change recorded, and an adapter that was
wrong needs a test that would have caught it — which, given the adapter is deliberately
untested, usually means a new fixture for the pure module below it.

### 4. Probe scripts are throwaway; the procedure is the artifact

Driving eleven tools and three resources through a real stdio MCP handshake needs a script.
That script is a probe, not a deliverable: it is deleted, and what survives is the document
describing what to run. A committed probe would rot against an org nobody has.

## Risks / Trade-offs

- **First contact may expose more than one night can fix** → fix what is real, record the
  rest precisely, and do not claim the adapter is validated beyond what was run.
- **Touching a production-classified org at all** → read-only, one query, and
  `--allow-production-write` never passed. The alternative is not verifying the guarantee the
  whole safety model rests on.
- **"It all worked" is a suspicious result for code that never ran** → if that is the
  outcome, the write-up must say what was _not_ exercised, because that is the more likely
  explanation than the code being perfect.
- **Captured output contains org identity** → redaction is checked before every commit in
  this change, and the check is a task rather than an intention.
