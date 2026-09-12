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
   * Mutating: `execute_anonymous_apex`, `dml_records`.
   *
   * Requires `--allow-write` **and** `--allow-mutating`, plus two-phase
   * confirmation on every call, plus `--allow-production-write` when the org is
   * production.
   *
   * The second flag is not ceremony. An operator who wants an agent that can
   * validate a deploy and run tests has asked for something quite different from
   * an agent that can execute arbitrary Apex, and `--allow-write` should not
   * hand them both.
   */
  Mutating = 2,
}

/** The flag that admits Tier 2, over and above `--allow-write`. */
export const MUTATING_FLAG = '--allow-mutating';

/** The flag that admits Tier 1. */
export const WRITE_FLAG = '--allow-write';

export const SAFETY_TIERS: readonly SafetyTier[] = [
  SafetyTier.Read,
  SafetyTier.SideEffecting,
  SafetyTier.Mutating,
];

/**
 * The flag that raises the ceiling to a given tier, for error and instruction
 * text.
 *
 * Tier 2 reports `--allow-mutating` alone rather than both flags, because it is
 * used in sentences of the form "restart the server with X". Naming only the
 * flag that is missing would be wrong for someone who has neither — so
 * {@link flagsForTier} gives the full set, and this gives the one that
 * distinguishes the tier.
 */
export function flagForTier(tier: SafetyTier): string | null {
  switch (tier) {
    case SafetyTier.Read:
      return null;
    case SafetyTier.SideEffecting:
      return WRITE_FLAG;
    case SafetyTier.Mutating:
      return MUTATING_FLAG;
  }
}

/**
 * Every flag a tier needs, in the order they would be typed.
 *
 * Tier 2 needs both, and an instruction that named only `--allow-mutating`
 * would send someone to a server that refuses to start — `--allow-mutating`
 * without `--allow-write` is a configuration error (see `config.ts`).
 */
export function flagsForTier(tier: SafetyTier): readonly string[] {
  switch (tier) {
    case SafetyTier.Read:
      return [];
    case SafetyTier.SideEffecting:
      return [WRITE_FLAG];
    case SafetyTier.Mutating:
      return [WRITE_FLAG, MUTATING_FLAG];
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
