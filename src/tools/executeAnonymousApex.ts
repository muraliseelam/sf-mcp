/**
 * `execute_anonymous_apex` — Tier 2. DESIGN.md §8.4, §8.5, §9.2.
 *
 * The most dangerous tool in this server. It runs arbitrary code as the
 * authenticated user, and there is no analysis of arbitrary Apex honest enough
 * to summarise what it will do. So the plan does not try:
 *
 * > **The plan shows the code. The human approves the code.**
 *
 * That single rule is why the body is capped — the plan has to *contain* it, and
 * the plan has to fit the response budget — and why there is no "summarise the
 * block" affordance anywhere below.
 *
 * ### Why the result is shaped the way it is
 *
 * A compile failure and a runtime failure are different events with different
 * fixes, and the org reports both through the same three fields. `anonymousApex.ts`
 * separates them, and this tool never merges them back: a model told "it failed"
 * would guess, and the guess it makes decides whether it edits syntax or logic.
 *
 * The third case is the one that gets forgotten: the block compiled and the org
 * did not say what happened next. Then the code *ran*, and the only safe answer
 * is to say so and refuse to characterise the outcome.
 */

import { z } from 'zod';

import { BYTES_PER_TOKEN, estimateTokens } from '../context/budget.js';
import { SfMcpError } from '../errors.js';
import {
  MAX_APEX_BODY_CHARS,
  logTail,
  nextStepFor,
  normalizeExecuteAnonymous,
  type AnonymousApexOutcome,
} from '../salesforce/anonymousApex.js';
import { isRateLimited } from '../salesforce/polling.js';
import type { ToolDefinition } from '../server/registry.js';
import type { ChangeEffect, OrgSummary } from '../types.js';
import { clampNextStep, confirmationTokenSchema, targetOrgSchema } from './common.js';
import { metaReserveTokens, type ToolOutcome } from './runtime.js';
import {
  defineConfirmedTool,
  rateLimitExhausted,
  type WriteOrgSession,
  type WriteToolContext,
} from './writeRuntime.js';

/**
 * What this tool tells a model it cannot predict.
 *
 * Deterministic text, so it carries nothing the plan hash is not already
 * covering. It exists because a plan that showed only the code would read as a
 * complete account, and "here is some Apex" is not an account of what Apex does.
 */
const UNKNOWNS: readonly string[] = [
  'Anonymous Apex can do anything the authenticated user can do, including DML on any object, callouts, and enqueuing async work. None of that is listed above, because nothing can list it without running the code.',
  'The block runs as the authenticated user, with that user’s permissions, sharing and record access — not as an integration user with a reduced profile.',
  'Apex is not transactional across a whole anonymous block unless the code makes it so. A block that throws part way through may leave earlier DML committed.',
  'Triggers, flows and validation rules fire as a consequence of anything this code does.',
];

const DESCRIPTION = [
  'Compile and run a block of anonymous Apex against an org. This is the most dangerous tool here: it runs arbitrary code as the authenticated user and can change or delete anything that user can.',
  'Prefer almost anything else. To read data use soql_query; to read schema use describe_object; to check that code compiles use deploy_validate, which persists nothing; to run tests use run_apex_tests. Reach for this only when the task genuinely needs to execute logic.',
  `Two-phase: call it without confirmationToken to get back the exact code that would run plus a token, show that to the user, then call again with the token. The token is valid for one call and five minutes. Nothing runs on the first call.`,
  `The body is capped at ${MAX_APEX_BODY_CHARS} characters because the plan must contain it in full. Anything larger belongs in an Apex class — deploy it and validate it instead.`,
  'The result says separately whether the code compiled and whether it succeeded, because the fix is different: a compile failure means nothing ran and the syntax is wrong, while a runtime failure means it ran, may have had partial effect, and the logic is wrong.',
  'Costs one API call. The debug log is not returned unless includeDebugLog is true, and then only its tail, within the response budget.',
  'A production org returns PRODUCTION_WRITE_NOT_ALLOWED unless the server was started with --allow-production-write. An org this server cannot identify is treated as production.',
].join(' ');

const schema = {
  apexCode: z
    .string()
    .min(1)
    .describe(
      `The Apex block to run, exactly as it will be executed. It appears verbatim in the confirmation plan, so write it for a human to read. At most ${MAX_APEX_BODY_CHARS} characters.`,
    ),
  includeDebugLog: z
    .boolean()
    .optional()
    .describe(
      'Return the tail of the org’s debug log. Default false. A debug log is large and is the fastest way to fill a context window, so ask for it only when System.debug output is the point of the call.',
    ),
  confirmationToken: confirmationTokenSchema,
  targetOrg: targetOrgSchema,
};

/** Carried from the planning phase into execution. */
interface ApexDraft {
  apexCode: string;
  includeDebugLog: boolean;
}

export function executeAnonymousApexTool(ctx: WriteToolContext): ToolDefinition {
  return defineConfirmedTool<typeof schema, ApexDraft>(ctx, {
    name: 'execute_anonymous_apex',
    title: 'Run anonymous Apex (requires confirmation)',
    description: DESCRIPTION,
    schema,

    // Reads nothing and costs nothing: the only thing worth checking before this
    // runs is the code itself, and we already have it.
    plan({ args, org }) {
      assertBodyFits(args.apexCode);
      const includeDebugLog = args.includeDebugLog === true;

      return Promise.resolve({
        kind: 'anonymous-apex' as const,
        // `includeDebugLog` is in the summary, and therefore in the hash, because
        // asking for a log changes how the org runs the block. A confirmation
        // should not be able to turn logging on for code that was approved
        // without it.
        summary: `run ${args.apexCode.length} characters of anonymous Apex against "${org.summary.alias}"${includeDebugLog ? ', returning the debug log' : ''}`,
        // The body verbatim, as its own effect, so it is inside the hash. §8.4.
        effects: [
          {
            verb: 'execute',
            target: 'AnonymousBlock',
            detail: args.apexCode,
          } satisfies ChangeEffect,
        ],
        reversible: false,
        draft: { apexCode: args.apexCode, includeDebugLog },
        apiCalls: 0,
      });
    },

    preview({ plan, apiCalls }) {
      return {
        data: {
          executed: false,
          plan,
          unknowns: UNKNOWNS,
          nextStep: clampNextStep(
            'Nothing has run. Show the code in plan.effects[0].detail to the user, and only if they approve it, call again with the same apexCode and this confirmationToken.',
          ),
        },
        truncation: null,
        apiCalls,
        // Deliberately no `items`: a plan is not a page. An over-budget plan is
        // refused by the runtime with RESULT_TOO_LARGE rather than emitted with
        // effects shed, because a plan missing an effect is not a plan.
      };
    },

    async execute({ org, ctx: inner, draft, apiCalls }) {
      const raw = await runBlock(org, draft);
      const outcome = normalizeExecuteAnonymous(raw);

      return buildResult({
        outcome,
        draft,
        raw,
        org: org.summary,
        maxResponseTokens: inner.config.maxResponseTokens,
        apiCalls: apiCalls + 1,
        headroomUnavailable: org.headroomUnavailable,
      });
    },
  });
}

/**
 * The org call, with the rate-limit failure named as row 13 asks.
 *
 * Note what is *not* here: no retry. `withRateLimitRetry` is right for enqueuing
 * a deploy, which is idempotent until it succeeds. It is wrong here — a retried
 * anonymous block may run twice, and this server will not do that to an org on
 * the strength of an ambiguous error.
 */
async function runBlock(org: WriteOrgSession, draft: ApexDraft): Promise<unknown> {
  try {
    return await org.write.executeAnonymousApex({
      apexCode: draft.apexCode,
      includeDebugLog: draft.includeDebugLog,
    });
  } catch (cause) {
    if (isRateLimited(cause)) throw rateLimitExhausted(cause, org.headroom);
    throw cause;
  }
}

/** The cap, refused with the two numbers the caller needs to act. */
function assertBodyFits(apexCode: string): void {
  if (apexCode.length <= MAX_APEX_BODY_CHARS) return;
  throw new SfMcpError(
    'INVALID_ARGUMENT',
    `The Apex block is ${apexCode.length} characters and the limit is ${MAX_APEX_BODY_CHARS}. The confirmation plan has to contain the code in full — there is no summary of arbitrary Apex safe to approve — so a block that could not fit a plan is refused rather than truncated.`,
    'Put the logic in an Apex class, deploy it, and call it from a short block. deploy_validate will check the class compiles without deploying it.',
  );
}

interface ResultInput {
  outcome: AnonymousApexOutcome;
  draft: ApexDraft;
  raw: unknown;
  org: OrgSummary;
  maxResponseTokens: number;
  apiCalls: number;
  headroomUnavailable: string | null;
}

/**
 * The result of a block that has **already run**.
 *
 * Which is why nothing here refuses. Everywhere else in this server, a payload
 * that will not fit is refused with `RESULT_TOO_LARGE`, because the caller can
 * narrow and ask again. Here the code has executed and the org may have changed;
 * refusing to report that would be the worst possible answer. So the only
 * variable-length field — the debug log — is fitted to whatever room is left,
 * and everything else is clamped by `anonymousApex.ts` to a known bound.
 */
function buildResult(input: ResultInput): ToolOutcome<Record<string, unknown>> {
  const { outcome } = input;

  const base: Record<string, unknown> = {
    executed: true,
    ...outcome,
    nextStep: clampNextStep(nextStepFor(outcome)),
    ...(input.headroomUnavailable === null ? {} : { apiBudgetUnknown: input.headroomUnavailable }),
  };

  if (!input.draft.includeDebugLog) {
    return { data: base, truncation: null, apiCalls: input.apiCalls };
  }

  const log = readLog(input.raw);
  if (log === null) {
    return {
      data: {
        ...base,
        debugLogUnavailable:
          'The debug log was requested but the org did not return one. That usually means no trace flag applies to this user; the execution result above is unaffected.',
      },
      truncation: null,
      apiCalls: input.apiCalls,
    };
  }

  return {
    data: fitLog(base, log, input.org, input.maxResponseTokens),
    truncation: null,
    apiCalls: input.apiCalls,
  };
}

function readLog(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const logs = (raw as { logs?: unknown }).logs;
  return typeof logs === 'string' && logs.length > 0 ? logs : null;
}

/**
 * The largest log tail that still fits, found by halving.
 *
 * Halving rather than arithmetic because the cost of a log inside JSON is not
 * proportional to its length: every newline becomes two bytes, every quote and
 * backslash likewise, and a log is mostly newlines. Rather than model that, the
 * loop asks the real question — does the serialized envelope fit — and shrinks
 * until the answer is yes. Bounded at 24 halvings, which reaches zero from any
 * log a Salesforce org will produce.
 *
 * Falling out of the loop with nothing is a real outcome and is reported as one:
 * the execution result still goes back, with the log replaced by a note saying
 * it did not fit.
 */
function fitLog(
  base: Record<string, unknown>,
  log: string,
  org: OrgSummary,
  maxResponseTokens: number,
): Record<string, unknown> {
  const reserve = metaReserveTokens(org) + estimateTokens(base);
  let budgetBytes = Math.floor(Math.max(0, maxResponseTokens - reserve) * BYTES_PER_TOKEN);

  for (let attempt = 0; attempt < 24 && budgetBytes > 0; attempt += 1) {
    const tail = logTail(log, budgetBytes);
    const candidate = withLog(base, tail.text, tail.bytesDropped);
    if (estimateTokens(candidate) + metaReserveTokens(org) <= maxResponseTokens) return candidate;
    budgetBytes = Math.floor(budgetBytes / 2);
  }

  return {
    ...base,
    debugLogUnavailable: `The debug log is ${Buffer.byteLength(log, 'utf8')} bytes and none of it fits alongside this result in the ${maxResponseTokens}-token response budget. The execution result above is complete. Raise --max-response-tokens if you need the log, but note that re-running this tool re-runs the code.`,
  };
}

function withLog(
  base: Record<string, unknown>,
  text: string,
  bytesDropped: number,
): Record<string, unknown> {
  return {
    ...base,
    debugLog: text,
    ...(bytesDropped === 0
      ? { debugLogComplete: true }
      : {
          debugLogComplete: false,
          debugLogBytesDropped: bytesDropped,
          debugLogNote: `This is the END of the log; ${bytesDropped} bytes were dropped from the front to fit the response budget. The exception and the last System.debug output are here. There is no way to page the rest — fetching it would mean running the code again.`,
        }),
  };
}
