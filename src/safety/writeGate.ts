/**
 * Two-phase confirmation and the write gates. DESIGN.md §8.5.
 *
 * v1 registers **no Tier 2 tool** (Q1). This machinery is built and unit-tested
 * anyway, deliberately: the write path is where an open-source Salesforce tool
 * earns or loses trust, and it should be reviewable before it is reachable.
 */

import { createHash, randomUUID } from 'node:crypto';

import { canonicalJson } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import type { ChangeEffect, ChangePlan, ChangePlanKind, OrgIdentity } from '../types.js';
import { flagForTier, tierName, type SafetyTier } from './tiers.js';

/** A plan expires five minutes after it is issued. */
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export interface WriteGateDeps {
  now: () => number;
  /**
   * Random per process, so a token never survives a restart. A token that
   * outlived the process would let a plan previewed against one configuration be
   * confirmed against another.
   */
  processNonce: string;
}

export function createProcessNonce(): string {
  return randomUUID();
}

export interface PlanInput {
  kind: ChangePlanKind;
  targetOrg: { alias: string; orgId18: string; isProduction: boolean };
  summary: string;
  effects: ChangeEffect[];
  reversible: boolean;
}

/**
 * Builds a plan and its token.
 *
 * The token is a hash of the plan itself, not a random handle, so it *is* the
 * statement "this exact set of effects was approved". A random handle would let
 * a model preview a one-class deploy and then execute a fifty-class one with the
 * same token, which is precisely the attack §8.5 exists to close.
 */
export function createChangePlan(input: PlanInput, deps: WriteGateDeps): ChangePlan {
  const issuedAt = deps.now();
  const unsigned = {
    kind: input.kind,
    targetOrg: input.targetOrg,
    summary: input.summary,
    effects: input.effects,
    reversible: input.reversible,
    requiresProductionFlag: input.targetOrg.isProduction,
  };

  return {
    ...unsigned,
    confirmationToken: computeConfirmationToken(
      unsigned,
      input.targetOrg.orgId18,
      deps.processNonce,
    ),
    expiresAt: new Date(issuedAt + CONFIRMATION_TTL_MS).toISOString(),
  };
}

/** `sha256(canonicalJson(plan minus token) + orgId18 + processNonce)`. */
export function computeConfirmationToken(
  unsignedPlan: Omit<ChangePlan, 'confirmationToken' | 'expiresAt'>,
  orgId18: string,
  processNonce: string,
): string {
  return createHash('sha256')
    .update(canonicalJson(unsignedPlan))
    .update(orgId18)
    .update(processNonce)
    .digest('hex');
}

export interface VerifyConfirmationInput {
  /** The plan recomputed from the *current* arguments. */
  currentPlan: ChangePlan;
  /** What the caller sent back, if anything. */
  providedToken: string | undefined;
  now: number;
}

/**
 * Checks a returned token against a freshly recomputed plan.
 *
 * @throws SfMcpError `CONFIRMATION_REQUIRED` when no token was supplied.
 * @throws SfMcpError `CONFIRMATION_EXPIRED` when the plan is older than 5 minutes.
 * @throws SfMcpError `CONFIRMATION_MISMATCH` when the plan changed since preview.
 */
export function verifyConfirmation(input: VerifyConfirmationInput): void {
  const { currentPlan, providedToken, now } = input;

  if (providedToken === undefined || providedToken.length === 0) {
    throw new SfMcpError(
      'CONFIRMATION_REQUIRED',
      `This call would ${currentPlan.summary}. Nothing has been executed. Review the ${currentPlan.effects.length} listed effect(s) and call again with the confirmationToken from this plan.`,
      'Show the plan to the user, then repeat the call passing `confirmationToken` from it.',
    );
  }

  if (Date.parse(currentPlan.expiresAt) <= now) {
    throw new SfMcpError(
      'CONFIRMATION_EXPIRED',
      `This confirmation expired at ${currentPlan.expiresAt}. Plans are valid for ${CONFIRMATION_TTL_MS / 60000} minutes so that an approval cannot be replayed against an org that has since changed.`,
      'Call the tool again without a confirmationToken to get a fresh plan, then confirm that one.',
    );
  }

  if (providedToken !== currentPlan.confirmationToken) {
    throw new SfMcpError(
      'CONFIRMATION_MISMATCH',
      'The plan changed since you previewed it, so this confirmation does not describe what would now happen. Nothing has been executed.',
      'Call the tool again without a confirmationToken to see the new plan, then confirm that one.',
    );
  }
}

/** Refuses a tool whose tier is above the configured ceiling. */
export function assertTierAllowed(toolName: string, tier: SafetyTier, maxTier: SafetyTier): void {
  if (tier <= maxTier) return;

  const flag = flagForTier(tier);
  throw new SfMcpError(
    'WRITE_NOT_ALLOWED',
    `"${toolName}" is a ${tierName(tier)} tool and this server was started without ${flag ?? 'the required flag'}.`,
    `Restart the server with ${flag ?? 'the required flag'}. Tools above the enabled tier are not registered, so this should be unreachable — report it if you see it.`,
  );
}

/**
 * Refuses a write against production unless it was explicitly allowed.
 *
 * `assumedProduction` orgs are refused on the same terms: an org we could not
 * identify is treated as production (§8.2), and the message says so, because
 * "we could not tell" and "it is production" must lead to the same behaviour but
 * not the same explanation.
 */
export function assertProductionWriteAllowed(
  identity: OrgIdentity,
  alias: string,
  allowProductionWrite: boolean,
): void {
  if (!identity.isProduction || allowProductionWrite) return;

  const because = identity.assumedProduction
    ? 'this org could not be identified, so it is treated as production'
    : 'this org is production';

  throw new SfMcpError(
    'PRODUCTION_WRITE_NOT_ALLOWED',
    `Refusing to write to "${alias}" (${identity.orgId18}): ${because}, and the server was started without --allow-production-write.`,
    identity.assumedProduction
      ? 'Confirm which org this is. If it really is a sandbox, check the connected user can query the Organization object; if it is production, restart with --allow-production-write only if that is intended.'
      : 'Restart the server with --allow-production-write only if writing to production is intended.',
  );
}
