/**
 * Safety tiers. DESIGN.md §8.1.
 *
 * The tier is a property of a tool, and a tool above the enabled tier is **not
 * registered at all** — it does not appear in `tools/list`. Two reasons: an
 * unavailable tool in the list is wasted context in every request, and a model
 * that cannot see a tool cannot try to talk its way into it. The server
 * `instructions` say which flag would enable the rest, so the model can tell the
 * user what to do instead of guessing.
 */

export enum SafetyTier {
  /** Read-only. Always available. */
  Read = 0,
  /**
   * Side-effecting but non-persisting: `deploy_validate`, `run_apex_tests`.
   * Requires `--allow-write`.
   *
   * These are not Tier 0 even though neither writes data: a check-only deploy
   * takes an org-wide deploy lock and can block a colleague's real deployment,
   * and a test run enqueues async Apex against daily limits. An agent should not
   * be able to do either to someone's org by default.
   */
  SideEffecting = 1,
  /**
   * Mutating. Requires `--allow-write` plus two-phase confirmation, and
   * `--allow-production-write` when the org is production.
   *
   * v1 registers **no** Tier 2 tool (Q1). The machinery in `writeGate.ts` is
   * built and tested so that the write path is reviewable before it is reachable.
   */
  Mutating = 2,
}

export const SAFETY_TIERS: readonly SafetyTier[] = [
  SafetyTier.Read,
  SafetyTier.SideEffecting,
  SafetyTier.Mutating,
];

/** The flag that raises the ceiling to a given tier, for error and instruction text. */
export function flagForTier(tier: SafetyTier): string | null {
  switch (tier) {
    case SafetyTier.Read:
      return null;
    case SafetyTier.SideEffecting:
    case SafetyTier.Mutating:
      return '--allow-write';
  }
}

export function tierName(tier: SafetyTier): string {
  switch (tier) {
    case SafetyTier.Read:
      return 'read';
    case SafetyTier.SideEffecting:
      return 'side-effecting';
    case SafetyTier.Mutating:
      return 'mutating';
  }
}

export function isTierEnabled(tier: SafetyTier, maxTier: SafetyTier): boolean {
  return tier <= maxTier;
}
