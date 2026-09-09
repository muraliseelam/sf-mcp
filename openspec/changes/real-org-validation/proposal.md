# real-org-validation

## Why

`src/salesforce/salesforceOrgProvider.ts` is the adapter to `@salesforce/core`, `jsforce` and
`source-deploy-retrieve`, and it is exercised by **zero tests**. That is deliberate: every
test mocks the `OrgProvider` seam, which is exactly what makes the suite trustworthy about
everything above the seam. But it means this adapter has never run.

Every guarantee this server makes — the budget, the tier gates, the production refusal —
has been proven against a fake. This change is the first time any of it meets a real org.

## What Changes

- All nine Tier 0 tools and all three resources are exercised against a **freshly created,
  throwaway scratch org**.
- On the scratch org only, the Tier 1 tools and the Tier 2 tools are exercised, including a
  full two-phase confirmation flow.
- **The refusal is verified against a real production-class org**: a read tool is pointed at
  one and must work, then a write tool is pointed at the same org and must refuse without
  `--allow-production-write`. That refusal is the guarantee everything else rests on.
- Any bug first contact exposes is fixed, and the fix is described.
- The result is written up in `docs/` as a **repeatable human procedure** — what to run, in
  what order, what success looks like, and what to do when it does not. It is not CI; it is
  what a person does before trusting this server with an org they care about.

## Capabilities

### New Capabilities

- `org-validation-procedure`: the documented, repeatable manual validation a person performs
  against a real org, and the safety rules that bound it.

### Modified Capabilities

None at proposal time. Bugs found during the run may require spec changes; each will be
recorded as its own delta rather than folded in silently.

## Impact

- `docs/ORG-VALIDATION.md` (new) — the procedure and its safety rules.
- `src/salesforce/salesforceOrgProvider.ts` and any pure module a real response contradicts.
- No credential, org id, username, instance URL or access token may enter the repository.

## Safety rules

These bound the whole change and are not negotiable.

- Create a **fresh scratch org** from a Dev Hub and use only that. Dev Hubs, in order of
  preference: `pbo`, `pbo2`, `orgfarm-dev`, `partner-pbo`.
- **Never write to** `audx-org`, `nsorg`, `orgfarm-dev-ed`, `pbo`, `pbo2`, `partner-pbo`,
  `orgfarm-dev`. Each reports `isSandbox: false`, so this server's own identity logic treats
  every one of them as production. Not as a write target, not as a deploy target, not as a
  diff target.
- The pre-existing scratch orgs `dev`, `int` and `qa` may be expired and are not reused.
- **Never pass `--allow-production-write`.** Not once.
- Delete the scratch org at the end.
- Redact any captured output before it goes near a commit.
