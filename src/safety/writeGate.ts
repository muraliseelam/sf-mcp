/**
 * Two-phase confirmation and the write gates. DESIGN.md §8.5.
 *
 * This machinery was built and unit-tested before anything could reach it, so
 * that the write path could be reviewed before it was reachable. The Tier 2
 * tools now reach it (`execute_anonymous_apex`, `dml_records`), and building
 * them found a defect that could not be seen while nothing called it — see
 * {@link ConfirmationRegistry}.
 *
 * ### The rule
 *
 * > A confirmation token may be **presented at most once**. Presenting it
 * > consumes it, whatever the outcome.
 *
 * One sentence, and everything below follows from it. A caller whose
 * confirmation was refused must go back and preview again, which is what every
 * refusal already tells them to do.
 */

import { createHash, randomUUID } from 'node:crypto';

import { canonicalJson } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import type { ChangeEffect, ChangePlan, ChangePlanKind, OrgIdentity } from '../types.js';
import { flagsForTier, tierName, type SafetyTier } from './tiers.js';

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
}

/**
 * Checks a returned token against a freshly recomputed plan.
 *
 * Expiry, single use and the org binding are **not** checked here — they are the
 * registry's job, because none of the three can be decided from a recomputed
 * plan. See {@link ConfirmationRegistry}. What is left is exactly the question
 * this function can answer: does the token the caller sent describe the change
 * that would now happen?
 *
 * @throws SfMcpError `CONFIRMATION_REQUIRED` when no token was supplied.
 * @throws SfMcpError `CONFIRMATION_MISMATCH` when the plan changed since preview.
 */
export function verifyConfirmation(input: VerifyConfirmationInput): void {
  const { currentPlan, providedToken } = input;

  if (providedToken === undefined || providedToken.length === 0) {
    throw new SfMcpError(
      'CONFIRMATION_REQUIRED',
      `This call would ${currentPlan.summary}. Nothing has been executed. Review the ${currentPlan.effects.length} listed effect(s) and call again with the confirmationToken from this plan.`,
      'Show the plan to the user, then repeat the call passing `confirmationToken` from it.',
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

// --- The registry ------------------------------------------------------------

/**
 * How long a spent or expired token is remembered after it stops being usable.
 *
 * Purely so the refusal can say *why*. Without this a replayed token is
 * indistinguishable from one that was never issued, and "you already used this"
 * is a much more useful thing to tell a model than "unknown token".
 */
export const CONFIRMATION_MEMORY_MS = 30 * 60 * 1000;

/**
 * Live confirmations held at once.
 *
 * A bound rather than a limit anyone should reach: five minutes of previews from
 * one client will not approach it. It exists because "a client only previews a
 * few times" is not a bound, and an unbounded map fed by a tool call is a way to
 * grow a long-running server's memory without limit.
 */
export const MAX_LIVE_CONFIRMATIONS = 128;

/** What the registry remembers about one issued confirmation. */
export interface ConfirmationRecord {
  /** The org the plan was previewed against. */
  orgId18: string;
  /** The alias it was previewed under, so a refusal can name something human. */
  alias: string;
  kind: ChangePlanKind;
  /** The tool that issued it. */
  toolName: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/**
 * The issued-token ledger. **This is what makes a token expire and single-use.**
 *
 * ### Why a ledger, and not something stateless
 *
 * The shipped design could not enforce either property, and neither defect was
 * visible while nothing called it:
 *
 * - **Expiry could never fire.** `verifyConfirmation` compared
 *   `currentPlan.expiresAt` against `now`, but `currentPlan` is the plan
 *   *recomputed at confirmation time*, so its expiry was always five minutes in
 *   the future. The token carries no timestamp — `expiresAt` is excluded from the
 *   hash — so nothing about a returned token said when it was issued.
 * - **Nothing prevented replay.** The token is a pure function of the plan, so
 *   the same token confirmed the same plan any number of times.
 *
 * Putting the issue time inside the token would fix the first and not the
 * second. A ledger fixes both, and buys a third thing that a stateless token
 * cannot: because the ledger remembers which org a token was issued against, a
 * cross-org attempt is refused with a message naming **both** orgs, rather than
 * being indistinguishable from any other hash mismatch.
 *
 * The ledger holds no plan, no arguments and no org data — an org id, an alias,
 * a kind, a tool name and an expiry. It is per server instance and never module
 * scope, and combined with the process nonce in the token itself, a token cannot
 * outlive the process that issued it.
 */
export class ConfirmationRegistry {
  private readonly live = new Map<string, ConfirmationRecord>();
  /** Tokens already presented, kept only long enough to say "already used". */
  private readonly spent = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxLive: number;

  constructor(options: { now: () => number; maxLive?: number }) {
    this.now = options.now;
    this.maxLive = options.maxLive ?? MAX_LIVE_CONFIRMATIONS;
  }

  /** Records a token this server just handed out. */
  issue(token: string, record: ConfirmationRecord): void {
    this.prune();
    // Oldest-first eviction. An evicted token is refused as "not issued", which
    // is the same refusal and the same remedy as any other unusable token.
    while (this.live.size >= this.maxLive) {
      const oldest = this.live.keys().next();
      if (oldest.done === true) break;
      this.live.delete(oldest.value);
    }
    this.live.set(token, record);
  }

  /**
   * Presents a token, consuming it.
   *
   * Consumption happens **before** any check that could fail, so the rule stays
   * the single sentence in the module comment: presenting a token spends it,
   * whatever the outcome. A caller whose confirmation is refused has to preview
   * again — which is what they would have to do anyway, since every refusal here
   * means the token did not describe what would now happen.
   *
   * @throws SfMcpError `CONFIRMATION_MISMATCH` when the token was already
   *         presented, was never issued by this process, or was issued against a
   *         different org.
   * @throws SfMcpError `CONFIRMATION_EXPIRED` when it is older than the TTL.
   */
  consume(input: { token: string; orgId18: string; alias: string }): ConfirmationRecord {
    const now = this.now();
    this.prune();

    if (this.spent.has(input.token)) {
      throw new SfMcpError(
        'CONFIRMATION_MISMATCH',
        'This confirmation token has already been used. A token is valid for exactly one call, so that an approval cannot be replayed. Nothing has been executed by this call.',
        'Call the tool again without a confirmationToken to get a fresh plan, then confirm that one.',
      );
    }

    const record = this.live.get(input.token);
    if (record === undefined) {
      throw new SfMcpError(
        'CONFIRMATION_MISMATCH',
        'This confirmation token was not issued by this server. Tokens do not survive a restart, and one that expired long ago is no longer remembered. Nothing has been executed.',
        'Call the tool again without a confirmationToken to get a fresh plan, then confirm that one.',
      );
    }

    // Spent from here on, for every path out of this method.
    this.live.delete(input.token);
    this.spent.set(input.token, record.expiresAt);

    if (record.expiresAt <= now) {
      throw new SfMcpError(
        'CONFIRMATION_EXPIRED',
        `This confirmation expired at ${new Date(record.expiresAt).toISOString()}. Plans are valid for ${CONFIRMATION_TTL_MS / 60_000} minutes, so that an approval cannot be applied to an org that has since changed. Nothing has been executed.`,
        'Call the tool again without a confirmationToken to get a fresh plan, then confirm that one.',
      );
    }

    if (record.orgId18 !== input.orgId18) {
      // The whole reason the ledger stores an org id. A token previewed against
      // a sandbox must never execute against production, and saying which two
      // orgs are involved is the difference between a model correcting itself
      // and a model retrying.
      throw new SfMcpError(
        'CONFIRMATION_MISMATCH',
        `This confirmation was issued for org "${record.alias}" (${record.orgId18}) but was presented against "${input.alias}" (${input.orgId18}). A plan approved for one org is never valid for another. Nothing has been executed.`,
        `Call the tool again without a confirmationToken against "${input.alias}" to see what would happen there, then confirm that plan.`,
      );
    }

    return record;
  }

  /** Live confirmations. Exposed for tests and for logging, never for lookup. */
  get liveCount(): number {
    return this.live.size;
  }

  /**
   * Drops what can no longer be reported on.
   *
   * Live entries are kept past their expiry so that `consume` can distinguish
   * "expired" from "never issued"; they are dropped once even that answer has
   * gone stale.
   */
  private prune(): void {
    const cutoff = this.now() - CONFIRMATION_MEMORY_MS;
    for (const [token, record] of this.live) {
      if (record.expiresAt <= cutoff) this.live.delete(token);
    }
    for (const [token, expiresAt] of this.spent) {
      if (expiresAt <= cutoff) this.spent.delete(token);
    }
  }
}

export interface ConfirmChangePlanInput {
  registry: ConfirmationRegistry;
  /** The plan recomputed from the arguments of *this* call. */
  currentPlan: ChangePlan;
  providedToken: string | undefined;
  orgId18: string;
  alias: string;
}

/**
 * The whole of phase two, in the order the checks have to happen.
 *
 * 1. **No token at all** is not a failure — it is the request for a preview, and
 *    `verifyConfirmation` raises `CONFIRMATION_REQUIRED` so the caller path is
 *    the same whether the tool decided to preview or the runtime did.
 * 2. **Consume** the token: single use, expiry, and the org binding.
 * 3. **Compare** it against the recomputed plan.
 *
 * Consuming before comparing is deliberate — see {@link ConfirmationRegistry}.
 *
 * @throws SfMcpError on every refusal. Returns normally only when the caller may
 *         proceed to execute exactly once.
 */
export function confirmChangePlan(input: ConfirmChangePlanInput): void {
  const { registry, currentPlan, providedToken, orgId18, alias } = input;

  if (providedToken === undefined || providedToken.length === 0) {
    verifyConfirmation({ currentPlan, providedToken });
    return;
  }

  registry.consume({ token: providedToken, orgId18, alias });
  verifyConfirmation({ currentPlan, providedToken });
}

/**
 * Refuses a tool whose tier is above the configured ceiling.
 *
 * Names **every** flag the tier needs rather than only the one that
 * distinguishes it: a Tier 2 tool needs `--allow-write` as well, and an
 * instruction that named only `--allow-mutating` would send someone to a server
 * that refuses to start.
 */
export function assertTierAllowed(toolName: string, tier: SafetyTier, maxTier: SafetyTier): void {
  if (tier <= maxTier) return;

  const flags = flagsForTier(tier);
  const named = flags.length === 0 ? 'the required flag' : flags.join(' ');
  throw new SfMcpError(
    'WRITE_NOT_ALLOWED',
    `"${toolName}" is a ${tierName(tier)} tool and this server was started without ${named}.`,
    `Restart the server with ${named}. Tools above the enabled tier are not registered, so this should be unreachable — report it if you see it.`,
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
