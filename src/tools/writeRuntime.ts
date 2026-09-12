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
import {
  assertProductionWriteAllowed,
  assertTierAllowed,
  confirmChangePlan,
  createChangePlan,
  type ConfirmationRegistry,
} from '../safety/writeGate.js';
import { SafetyTier } from '../safety/tiers.js';
import { apiHeadroom, type ApiHeadroom } from '../salesforce/limits.js';
import { isRateLimited } from '../salesforce/polling.js';
import type { OrgWriteConnection, WriteOrgProvider } from '../salesforce/orgProvider.js';
import type { ChangeEffect, ChangePlan, ChangePlanKind, OrgSummary } from '../types.js';
import { describeCause } from '../errors.js';
import type { ToolDefinition, ToolInvocation } from '../server/registry.js';
import { estimateTokens } from '../context/budget.js';
import {
  MAX_NEXT_STEP_CHARS,
  defineTool,
  metaReserveTokens,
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
  /**
   * The issued-confirmation ledger. Per server instance, never module scope.
   *
   * Only `defineConfirmedTool` touches it. See `safety/writeGate.ts` for why a
   * ledger exists at all rather than a self-describing token.
   */
  confirmations: ConfirmationRegistry;
  /** Random per process, so a confirmation token cannot outlive a restart. */
  processNonce: string;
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
      const budget = await applyWriteGates(ctx, spec.name, spec.tier, org);
      const write = await openWriteConnection(ctx, args);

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
 * Gates 1 to 3, shared by both write runtimes.
 *
 * Extracted rather than duplicated because {@link defineConfirmedTool} needs the
 * same three checks in the same order but must **not** take gate 4 — a preview
 * that opened a write connection would be a side effect on a call whose entire
 * promise is that it has none.
 */
async function applyWriteGates(
  ctx: WriteToolContext,
  toolName: string,
  tier: SafetyTier.SideEffecting | SafetyTier.Mutating,
  org: OrgSession,
): Promise<{ headroom: ApiHeadroom | null; reason: string | null }> {
  assertTierAllowed(toolName, tier, ctx.config.maxTier);
  assertProductionWriteAllowed(org.identity, org.summary.alias, ctx.config.allowProductionWrite);

  const budget = await readApiHeadroom(ctx, org);
  if (budget.headroom?.exhausted === true) throw apiLimitExhausted(budget.headroom);
  return budget;
}

/** Gate 4. Opened last, so a refused call never opens one. */
function openWriteConnection(ctx: WriteToolContext, args: unknown): Promise<OrgWriteConnection> {
  return ctx.writeProvider.getWriteConnection(readTargetOrg(args) ?? ctx.config.targetOrg);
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

// --- The Tier 2 runtime ------------------------------------------------------

/**
 * What a tool's `plan` phase produces.
 *
 * Everything a human is being asked to approve is in `effects` and `summary`,
 * because those two are what the confirmation token hashes. `draft` is whatever
 * the tool needs to carry from planning into execution — resolved records, a
 * normalised body — and is deliberately **not** hashed: it is a working value,
 * and anything in it that matters to the approval belongs in an effect.
 */
export interface PlanDraft<D> {
  kind: ChangePlanKind;
  /** One line, readable by a human. Part of the hash. */
  summary: string;
  /** Itemised, never elided. Part of the hash. */
  effects: ChangeEffect[];
  reversible: boolean;
  /** Carried into `preview` and `execute`. Not hashed. */
  draft: D;
  /** API calls the planning phase consumed. Counted, not estimated. */
  apiCalls: number;
}

export interface ConfirmedPlanInput<A> {
  args: A;
  /**
   * The org, with its **read** connection only.
   *
   * A plan may query and describe. It has no write member to reach for, which is
   * what makes "the preview executes nothing" a property of the type rather than
   * a claim about the code.
   */
  org: OrgSession;
  ctx: WriteToolContext;
  invocation: ToolInvocation;
}

export interface ConfirmedRenderInput<A, D> {
  args: A;
  org: OrgSession;
  ctx: WriteToolContext;
  plan: ChangePlan;
  draft: D;
  apiCalls: number;
}

export interface ConfirmedExecuteInput<A, D> {
  args: A;
  /** The org, now with its write connection. Reachable only from here. */
  org: WriteOrgSession;
  ctx: WriteToolContext;
  invocation: ToolInvocation;
  plan: ChangePlan;
  draft: D;
  /** Calls already spent by the planning phase, for the total in `meta`. */
  apiCalls: number;
}

export interface ConfirmedToolSpec<S extends ZodRawShape, D> {
  name: string;
  title?: string;
  description: string;
  /** Must include `confirmationToken`; see `common.ts`. */
  schema: S;
  /** Reads the org and describes what would happen. Runs on every call. */
  plan: (input: ConfirmedPlanInput<z.infer<z.ZodObject<S>>>) => Promise<PlanDraft<D>>;
  /** Renders phase one. Synchronous: it has nothing left to ask the org. */
  preview: (input: ConfirmedRenderInput<z.infer<z.ZodObject<S>>, D>) => ToolOutcome<unknown>;
  /** Phase two. Called **only** after a token was consumed and matched. */
  execute: (
    input: ConfirmedExecuteInput<z.infer<z.ZodObject<S>>, D>,
  ) => Promise<ToolOutcome<unknown>>;
}

/**
 * Turns a Tier 2 spec into a registrable tool.
 *
 * ### Why a Tier 2 tool is three functions rather than one body
 *
 * This function is the **only** caller of `spec.execute`, and it calls it only
 * after `confirmChangePlan` has returned. A tool cannot execute before it is
 * confirmed because there is nowhere to put the code that would: its planning
 * phase is handed an `OrgSession`, which has no write connection on it, and its
 * execution phase is only ever invoked from here.
 *
 * That is the same move `ValidationDeployOptions.checkOnly: true` makes for
 * `deploy_validate`. A comment saying "confirm first" does not fail builds.
 *
 * ### The order, and why it is this order
 *
 * 1. **Tier, production, API budget** — the same three gates every write tool
 *    passes, in the same order, from the same function.
 * 2. **Plan.** Reads the org. On *every* call, including the confirming one: the
 *    plan being confirmed has to be recomputed from the arguments and the org as
 *    they are now, or the confirmation would be checking a memory instead of a
 *    fact.
 * 3. **No token** → register the plan and return it. A successful call that did
 *    nothing, which is what §8.5 asks for.
 * 4. **Token** → consume it (single use, expiry, org binding) and compare it to
 *    the plan just recomputed.
 * 5. **Open the write connection**, and execute exactly once.
 */
export function defineConfirmedTool<S extends ZodRawShape, D>(
  ctx: WriteToolContext,
  spec: ConfirmedToolSpec<S, D>,
): ToolDefinition {
  const inner: ToolSpec<S> = {
    name: spec.name,
    tier: SafetyTier.Mutating,
    ...(spec.title === undefined ? {} : { title: spec.title }),
    description: spec.description,
    schema: spec.schema,
    async body({ args, org, invocation }) {
      const budget = await applyWriteGates(ctx, spec.name, SafetyTier.Mutating, org);

      const drafted = await spec.plan({ args, org, ctx, invocation });
      const plan = createChangePlan(
        {
          kind: drafted.kind,
          targetOrg: {
            alias: org.summary.alias,
            orgId18: org.orgId18,
            isProduction: org.identity.isProduction,
          },
          summary: drafted.summary,
          effects: drafted.effects,
          reversible: drafted.reversible,
        },
        { now: ctx.now, processNonce: ctx.processNonce },
      );

      // Before a token exists for it. The runtime would refuse the envelope
      // anyway, but by then the ledger would hold a confirmation for a plan
      // nobody saw. An undelivered token is inert; it is still not a state
      // this server should be in.
      assertPlanFits(ctx, org.summary, plan);

      const providedToken = readConfirmationToken(args);

      if (providedToken === undefined) {
        ctx.confirmations.issue(plan.confirmationToken, {
          orgId18: org.orgId18,
          alias: org.summary.alias,
          kind: drafted.kind,
          toolName: spec.name,
          expiresAt: Date.parse(plan.expiresAt),
        });
        return spec.preview({
          args,
          org,
          ctx,
          plan,
          draft: drafted.draft,
          apiCalls: drafted.apiCalls,
        });
      }

      confirmChangePlan({
        registry: ctx.confirmations,
        currentPlan: plan,
        providedToken,
        orgId18: org.orgId18,
        alias: org.summary.alias,
      });

      const write = await openWriteConnection(ctx, args);

      return spec.execute({
        args,
        org: { ...org, write, headroom: budget.headroom, headroomUnavailable: budget.reason },
        ctx,
        invocation,
        plan,
        draft: drafted.draft,
        apiCalls: drafted.apiCalls,
      });
    },
  };

  return defineTool(ctx, inner);
}

/**
 * A plan is refused whole rather than shortened. §8.5: a plan with an effect
 * missing is not a plan.
 *
 * This is the plan on its own against the whole budget, so it is a necessary
 * condition, not the runtime's final check: a plan that passes here can still be
 * refused once the unknowns and the envelope are added, and the runtime's
 * `RESULT_TOO_LARGE` covers that. What this guarantees is that a plan which
 * could never fit is never issued a token.
 *
 * @throws SfMcpError `RESULT_TOO_LARGE`.
 */
function assertPlanFits(ctx: WriteToolContext, org: OrgSummary, plan: ChangePlan): void {
  const needed = estimateTokens(plan) + metaReserveTokens(org);
  if (needed <= ctx.config.maxResponseTokens) return;
  throw new SfMcpError(
    'RESULT_TOO_LARGE',
    `This plan alone is about ${needed} tokens against a response budget of ${ctx.config.maxResponseTokens}, and a plan is never shortened — a plan with an effect missing is not a plan. Nothing has been issued or executed.`,
    'Send fewer records or a shorter block and preview again, or restart the server with a larger --max-response-tokens.',
  );
}

/**
 * The confirmation token from parsed arguments.
 *
 * Read from the raw argument object rather than through the schema's inferred
 * type so that this runtime does not have to constrain every Tier 2 tool's
 * schema generic. The schema still declares the field — `confirmationTokenSchema`
 * in `common.ts` — so a caller who sends the wrong type is refused by validation
 * before reaching here.
 */
function readConfirmationToken(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const value = (args as Record<string, unknown>)['confirmationToken'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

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
