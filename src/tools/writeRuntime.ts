/**
 * The Tier 1 tool runtime. DESIGN.md §8.1, §8.2, §11 rows 12, 13, 17, 18.
 *
 * `defineTool` is the only place a tool response is built. This file is the only
 * place a tool acquires a **side effect**, and it wraps `defineTool` rather than
 * duplicating it, so a Tier 1 tool gets exactly the same argument validation,
 * org resolution, error rendering, telemetry and budget proof as a Tier 0 one —
 * plus the gates, in a fixed order, in one place.
 *
 * ### Why the write surface is a separate type
 *
 * A read tool body's context is a {@link ToolContext} and its org is an
 * `OrgSession`. Neither type has a write member on it, so a Tier 0 tool cannot
 * name one: `ctx.writeProvider` and `org.write` are compile errors in every file
 * that does not opt into {@link WriteToolContext}. That is the whole mechanism,
 * and it is a mechanism rather than a convention — the tier boundary is checked
 * by `tsc`, on every build, without anyone remembering to look.
 *
 * ### The gate order, and why it is this order
 *
 * 1. **Tier** (row 17). Unreachable in practice, because a tool above the
 *    ceiling is never registered — kept as a backstop, since "unreachable"
 *    depends on registration being right.
 * 2. **Production** (row 18). Before anything is enqueued, and before we spend a
 *    call on limits. An org we could not identify is production (§8.2).
 * 3. **API budget** (row 12). `/limits` is free, so this costs nothing, and
 *    refusing here is friendlier than letting the org refuse mid-deploy.
 * 4. **Open the write connection.** Last, so a refused call never opens one.
 */

import type { ZodRawShape, z } from 'zod';

import { SfMcpError } from '../errors.js';
import { assertProductionWriteAllowed, assertTierAllowed } from '../safety/writeGate.js';
import type { SafetyTier } from '../safety/tiers.js';
import { apiHeadroom, type ApiHeadroom } from '../salesforce/limits.js';
import { isRateLimited } from '../salesforce/polling.js';
import type { OrgWriteConnection, WriteOrgProvider } from '../salesforce/orgProvider.js';
import { describeCause } from '../errors.js';
import type { ToolDefinition, ToolInvocation } from '../server/registry.js';
import { estimateTokens } from '../context/budget.js';
import {
  MAX_NEXT_STEP_CHARS,
  defineTool,
  type OrgSession,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from './runtime.js';

/**
 * A context that can open the write surface.
 *
 * Structurally a superset of {@link ToolContext}, so one object serves the whole
 * catalog: the Tier 0 tools declare the narrow type and therefore cannot see
 * `writeProvider`, while the Tier 1 tools declare this one and can.
 */
export interface WriteToolContext extends ToolContext {
  writeProvider: WriteOrgProvider;
}

/** Longest org-supplied failure text this server copies into `data`. */
export const MAX_CAUSE_CHARS = 240;

/**
 * The worst case of everything a write tool adds to `data` besides its page.
 *
 * Passed to `createWriter` so the page is sized against what will actually be
 * serialised. Deliberately maximal — the largest safe integer for every count,
 * a full-length `nextStep`, a full-length budget note — because reserving too
 * much costs a couple of rows and reserving too little loses them.
 */
export function writeDataReserve(fixed: Record<string, unknown>): number {
  return estimateTokens({
    ...fixed,
    enqueued: true,
    checkOnly: true,
    failures: [],
    failureCount: Number.MAX_SAFE_INTEGER,
    apiBudgetUnknown: 'x'.repeat(MAX_CAUSE_CHARS + 120),
    nextStep: 'x'.repeat(MAX_NEXT_STEP_CHARS),
  });
}

/** One resolved org, as a *write* tool body sees it. */
export interface WriteOrgSession extends OrgSession {
  /** The two enqueue calls. Nothing else in the server ever holds one. */
  write: OrgWriteConnection;
  /** The org's remaining daily request budget, or `null` when unreadable. */
  headroom: ApiHeadroom | null;
  /**
   * Why the budget could not be read, when it could not.
   *
   * Reported rather than swallowed: a Tier 1 call that proceeded without
   * checking must say that it did, or `meta.limitsRemaining` being absent looks
   * like an oversight instead of a fact about the org.
   */
  headroomUnavailable: string | null;
}

export interface WriteToolBodyInput<A> {
  args: A;
  org: WriteOrgSession;
  ctx: WriteToolContext;
  invocation: ToolInvocation;
}

export interface WriteToolSpec<S extends ZodRawShape> {
  name: string;
  /** Tier 0 has no business here; the type says so. */
  tier: SafetyTier.SideEffecting | SafetyTier.Mutating;
  title?: string;
  description: string;
  schema: S;
  body: (input: WriteToolBodyInput<z.infer<z.ZodObject<S>>>) => Promise<ToolOutcome<unknown>>;
}

/**
 * Turns a Tier 1 spec into a registrable tool.
 *
 * @see the module comment for the gate order.
 */
export function defineWriteTool<S extends ZodRawShape>(
  ctx: WriteToolContext,
  spec: WriteToolSpec<S>,
): ToolDefinition {
  const inner: ToolSpec<S> = {
    name: spec.name,
    tier: spec.tier,
    ...(spec.title === undefined ? {} : { title: spec.title }),
    description: spec.description,
    schema: spec.schema,
    async body({ args, org, invocation }) {
      assertTierAllowed(spec.name, spec.tier, ctx.config.maxTier);
      assertProductionWriteAllowed(
        org.identity,
        org.summary.alias,
        ctx.config.allowProductionWrite,
      );

      const budget = await readApiHeadroom(ctx, org);
      if (budget.headroom?.exhausted === true) throw apiLimitExhausted(budget.headroom);

      const write = await ctx.writeProvider.getWriteConnection(
        readTargetOrg(args) ?? ctx.config.targetOrg,
      );

      return spec.body({
        args,
        org: { ...org, write, headroom: budget.headroom, headroomUnavailable: budget.reason },
        ctx,
        invocation,
      });
    },
  };

  return defineTool(ctx, inner);
}

/**
 * Reads the daily request budget, through the same 60-second cache `org_limits`
 * fills. Costs nothing when that cache is warm, and `/limits` is exempt from the
 * daily budget in any case.
 *
 * **A failed `/limits` read does not refuse the call.** The endpoint needs "View
 * Setup and Configuration", which a restricted integration user — exactly the
 * kind of user an admin gives an agent — may not have. Failing closed there
 * would make the Tier 1 tools unusable for the most careful configuration, in
 * exchange for a control the org enforces itself regardless: this gate is an
 * early, legible refusal, not the actual limit. The reason travels back in the
 * response (`apiBudgetUnknown`), so it is reported rather than swallowed.
 */
async function readApiHeadroom(
  ctx: ToolContext,
  org: OrgSession,
): Promise<{ headroom: ApiHeadroom | null; reason: string | null }> {
  try {
    const limits = await ctx.caches.limits.getOrLoad(org.summary.alias, () =>
      org.connection.limits(),
    );
    return { headroom: apiHeadroom(limits), reason: null };
  } catch (cause) {
    // Clamped because this string goes into `data`, and tools reserve budget
    // for their non-page `data` against a fixed upper bound. An org error
    // message is arbitrary text and would blow that reserve.
    const detail = describeCause(cause).slice(0, MAX_CAUSE_CHARS);
    return {
      headroom: null,
      reason: `The org did not answer /limits (${detail}), so the remaining daily API request budget could not be checked before this call.`,
    };
  }
}

/** Row 12: refuse a Tier 1 call when the daily budget is all but gone. */
export function apiLimitExhausted(headroom: ApiHeadroom): SfMcpError {
  return new SfMcpError(
    'API_LIMIT_EXHAUSTED',
    `This org has used ${headroom.used} of its ${headroom.max} daily API requests (${headroom.percentUsed}%), leaving ${headroom.remaining}. Side-effecting tools are refused at or above 95% so that the requests left go to whatever is already running in this org.`,
    'Wait for the daily limit to reset, or ask an admin to raise it. Read tools still work; org_limits shows the current figures.',
  );
}

/**
 * Row 13: a call the org rate-limited even after every retry.
 *
 * Carries the remaining-limit numbers the failure table asks for when they are
 * known, and says they are unknown when they are not — rather than reporting a
 * zero that reads as a fact.
 */
export function rateLimitExhausted(cause: unknown, headroom: ApiHeadroom | null): SfMcpError {
  const usage =
    headroom === null
      ? 'The org did not report its daily request budget, so the current usage is unknown.'
      : `The org reports ${headroom.used} of ${headroom.max} daily API requests used (${headroom.percentUsed}%), ${headroom.remaining} remaining.`;

  return new SfMcpError(
    'API_LIMIT_EXHAUSTED',
    `The org rate-limited this request with REQUEST_LIMIT_EXCEEDED and kept doing so after every retry. ${usage}`,
    'Wait for the concurrent load on this org to drop and retry, or check org_limits to see which limit is under pressure. Nothing was started.',
    // The org's own error is kept as the cause rather than discarded: it is not
    // shown to the model, but it is what a maintainer needs from a bug report.
    cause,
  );
}

/** True when a failure is worth describing as a rate limit rather than an error. */
export { isRateLimited };

/**
 * The org alias from parsed arguments.
 *
 * Read here as well as in `defineTool` because the write connection is a second
 * resolution against the same alias, and using a different source for the two
 * could open a write connection to an org other than the one the answer
 * describes.
 */
function readTargetOrg(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const value = (args as Record<string, unknown>)['targetOrg'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
