/**
 * `deploy_validate` — Tier 1. DESIGN.md §8.1, §9.2, §11 rows 12–14, §16 Q5.
 *
 * A check-only deploy. It persists nothing, and it *cannot* persist anything:
 * the only member on the write surface is `validateDeploy`, and the options it
 * takes have `checkOnly` typed as the literal `true` (see
 * `salesforce/deployRequest.ts`). There is no argument, flag or code path that
 * turns this tool into a deploy.
 *
 * It is Tier 1 rather than Tier 0 because a check-only deploy still takes an
 * **org-wide deploy lock**, which can block a colleague's real deployment. That
 * is a side effect on a shared resource even though nothing is written.
 *
 * ### Why this tool has no cursor
 *
 * Every other paging tool in this server takes a `cursor`. This one must not:
 * calling it again is how you start *another* validation, so a model paging
 * through failures would take the deploy lock once per page. The truncation hint
 * points at `get_deploy_status` instead, which is Tier 0, costs one API call,
 * pages properly, and is already the tool that answers "why did this fail".
 */

import { z } from 'zod';

import { SafetyTier } from '../safety/tiers.js';
import { collectFailures, toDeploySummary, type DeployFailure } from '../salesforce/deploy.js';
import {
  DEPLOY_TEST_LEVELS,
  DEFAULT_DEPLOY_TEST_LEVEL,
  MAX_DEPLOY_FILTER_COMPONENTS,
  MAX_SPECIFIED_TESTS,
  describeValidation,
  validationDeployOptions,
} from '../salesforce/deployRequest.js';
import type { DeployStartResult, DeployStatusResult } from '../salesforce/orgProvider.js';
import {
  MAX_WAIT_SECONDS,
  clampWaitSeconds,
  pollUntilDone,
  withRateLimitRetry,
  type PollClock,
} from '../salesforce/polling.js';
import type { ToolDefinition } from '../server/registry.js';
import { resolveInsideProject } from '../util/paths.js';
import { clampNextStep, targetOrgSchema, truncationNote } from './common.js';
import { createWriter, pageOutcome, type ToolContext, type ToolOutcome } from './runtime.js';
import {
  defineWriteTool,
  isRateLimited,
  rateLimitExhausted,
  writeDataReserve,
  type WriteOrgSession,
  type WriteToolContext,
} from './writeRuntime.js';

const DESCRIPTION = [
  'Validate that local Salesforce source would deploy cleanly, without deploying it. To read the outcome of a deployment that already exists, use get_deploy_status with its id — that is Tier 0 and much cheaper. To run tests without deploying anything, use run_apex_tests.',
  'Costs one API call to start, plus one per poll. It takes an org-wide deploy lock for the duration, which blocks anyone else deploying to this org, so validate the smallest sourcePath that answers your question.',
  `Nothing is ever persisted: this call is check-only by construction, not by a flag. By default it returns a deployId immediately and does not wait; pass wait (seconds, ceiling ${MAX_WAIT_SECONDS}) to poll with backoff and get the outcome in one call.`,
  'When it does wait, it returns one budget-bounded page: failures first, component failures before the test failures they usually cause, and successful components as a count rather than a list.',
  'Cheaper path: leave wait at 0, then call get_deploy_status once when you expect it to be done. Waiting the full 120 seconds costs eight API calls; coming back later costs one.',
  `Test level defaults to ${DEFAULT_DEPLOY_TEST_LEVEL}, which is much faster; RunSpecifiedTests needs runTests to name the classes, and naming classes under any other level is rejected rather than silently ignored.`,
  'If the response is truncated, what was withheld is the tail of the failure list; page it with get_deploy_status, never by calling this tool again — a second call starts a second validation.',
  'A sourcePath outside the server’s --project-dir returns PATH_OUTSIDE_PROJECT naming that directory. An org at or above 95% of its daily API requests returns API_LIMIT_EXHAUSTED with the figures. A production org returns PRODUCTION_WRITE_NOT_ALLOWED unless the server was started with --allow-production-write.',
].join(' ');

const schema = {
  sourcePath: z
    .string()
    .min(1)
    .describe(
      'File or directory of Salesforce source to validate, absolute or relative to the server’s --project-dir. Must resolve inside that directory. Narrow it — validating force-app when you changed one class holds the deploy lock for far longer.',
    ),
  components: z
    .array(
      z.object({
        type: z.string().min(1).describe('Metadata API type, for example ApexClass.'),
        fullName: z.string().min(1).describe('Component API name, for example AccountService.'),
      }),
    )
    .max(MAX_DEPLOY_FILTER_COMPONENTS)
    .optional()
    .describe(
      `Optional filter: validate only these components from within sourcePath, at most ${MAX_DEPLOY_FILTER_COMPONENTS}. Omit to validate everything sourcePath resolves to.`,
    ),
  testLevel: z
    .enum(DEPLOY_TEST_LEVELS)
    .optional()
    .describe(
      `Which Apex tests the validation runs. Default ${DEFAULT_DEPLOY_TEST_LEVEL}. RunSpecifiedTests requires runTests; RunLocalTests and RunAllTestsInOrg ignore it and are far slower.`,
    ),
  runTests: z
    .array(z.string().min(1))
    .max(MAX_SPECIFIED_TESTS)
    .optional()
    .describe(
      `Apex test class names, only with testLevel RunSpecifiedTests. At most ${MAX_SPECIFIED_TESTS}. Naming classes under any other test level is an error, because the org would silently ignore them.`,
    ),
  wait: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `Seconds to poll before giving up and returning the deployId. Default 0 (return immediately, no polling at all). Ceiling ${MAX_WAIT_SECONDS}; larger values are clamped, not refused. Running out of wait is not an error — you get the id and poll get_deploy_status.`,
    ),
  targetOrg: targetOrgSchema,
};

export function deployValidateTool(ctx: WriteToolContext): ToolDefinition {
  return defineWriteTool(ctx, {
    name: 'deploy_validate',
    tier: SafetyTier.SideEffecting,
    title: 'Validate a deployment without deploying',
    description: DESCRIPTION,
    schema,
    async body({ args, org, ctx: inner, invocation }) {
      // Q5: the path is resolved and proven inside --project-dir before anything
      // touches the org, so an escaping path never even starts a validation.
      const sourcePath = resolveInsideProject(
        inner.config.projectDir,
        args.sourcePath,
        'sourcePath',
      );

      const options = validationDeployOptions({
        ...(args.testLevel === undefined ? {} : { testLevel: args.testLevel }),
        ...(args.runTests === undefined ? {} : { runTests: args.runTests }),
      });

      const clock: PollClock = { now: inner.now, sleep: inner.sleep };

      const started = await guardRateLimit(org, () =>
        withRateLimitRetry({
          clock,
          signal: invocation.signal,
          operation: () =>
            org.write.validateDeploy({
              sourcePath,
              include: args.components ?? [],
              options,
            }),
        }),
      );

      // The enqueue was one; each poll below is one more.
      let apiCalls = 1;
      const summary = describeValidation({
        sourcePath,
        componentCount: started.componentCount,
        options,
      });
      const common = { started, summary, sourcePath, org, ctx: inner };

      const waitSeconds = clampWaitSeconds(args.wait);
      if (waitSeconds === 0) return notPolled({ ...common, apiCalls });

      const outcome = await pollUntilDone<DeployStatusResult>({
        clock,
        deadlineAt: inner.now() + waitSeconds * 1_000,
        signal: invocation.signal,
        check: async () => {
          apiCalls += 1;
          // Through `unknown` and normalised: the declared return type is a
          // promise about the API, not about what this org actually sent. An
          // org that answers a status read with `null` is reporting on a deploy
          // *we started*, so it means "no detail yet", not "no such deploy" —
          // and an empty status reads as InProgress rather than crashing.
          const raw: unknown = await guardRateLimit(org, () =>
            withRateLimitRetry({
              clock,
              signal: invocation.signal,
              operation: () => org.connection.deployStatus(started.deployId),
            }),
          );
          return typeof raw === 'object' && raw !== null ? raw : {};
        },
        isDone: (status) => status.done === true,
        onProgress: (status, attempt) => {
          invocation.reportProgress({
            progress: attempt,
            message: `Validating ${started.deployId}: ${String(status.status ?? 'InProgress')}, ${status.numberComponentsDeployed ?? 0}/${status.numberComponentsTotal ?? started.componentCount} components.`,
          });
        },
      });

      return polled({
        ...common,
        apiCalls,
        status: outcome.value,
        done: outcome.done,
        waitSeconds,
      });
    },
  });
}

/**
 * A rate limit the org kept applying after every retry becomes row 13's
 * `API_LIMIT_EXHAUSTED` with the numbers attached. Anything else is rethrown
 * untouched, so a real deploy error reaches the model as itself.
 */
async function guardRateLimit<T>(org: WriteOrgSession, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (isRateLimited(cause)) throw rateLimitExhausted(cause, org.headroom);
    throw cause;
  }
}

interface CommonInput {
  started: DeployStartResult;
  summary: string;
  sourcePath: string;
  org: WriteOrgSession;
  ctx: ToolContext;
  apiCalls: number;
}

/** The default path: started, not waited on, one API call spent. */
function notPolled(input: CommonInput): ToolOutcome<Record<string, unknown>> {
  const data = {
    ...baseData(input),
    status: 'Queued',
    done: false,
    summary: input.summary,
    failures: [] as DeployFailure[],
    failureCount: 0,
    nextStep: clampNextStep(
      `The validation is running. Call get_deploy_status with deployId "${input.started.deployId}" to see whether it passed; pass \`wait\` here next time if you would rather have the answer in one call.`,
    ),
  };
  return pageOutcome(data, 'failures', null, input.apiCalls);
}

/** The `wait` path: a real status, whether or not it finished in time. */
function polled(
  input: CommonInput & { status: DeployStatusResult; done: boolean; waitSeconds: number },
): ToolOutcome<Record<string, unknown>> {
  const deployId = input.started.deployId;
  const status = toDeploySummary(input.status, deployId);
  const failures = collectFailures(input.status);

  // The same reduction `get_deploy_status` performs, for the same reason: a
  // validation that fails with 4,000 successes and three errors must spend its
  // budget on the three.
  // Reserve room for the summary and the narrative fields before the failure
  // list is filled, so the runtime's fit-proof never has to shed a failure it
  // already counted. See `createWriter`.
  const writer = createWriter<DeployFailure>(
    input.ctx,
    input.org.summary,
    writeDataReserve({ ...status, ...baseData(input), summary: input.summary }),
  );
  const emitted: DeployFailure[] = [];
  for (const failure of failures) {
    if (!writer.tryPush(failure)) break;
    emitted.push(failure);
  }
  const withheld = failures.length - emitted.length;

  const data = {
    ...status,
    // After the org's own summary, not before: this server started a check-only
    // deploy, so `checkOnly: true` is a fact about the request. An org response
    // that said otherwise would be reporting on something we did not do.
    ...baseData(input),
    summary: input.summary,
    failures: emitted,
    failureCount: failures.length,
    nextStep: clampNextStep(nextStepFor(input.done, status.success, deployId, input.waitSeconds)),
  };

  if (withheld <= 0) return pageOutcome(data, 'failures', null, input.apiCalls);

  return pageOutcome(
    data,
    'failures',
    truncationNote({
      returned: emitted.length,
      withheld,
      reason: 'token-budget',
      // Deliberately no cursor: calling this tool again would start a second
      // validation and take the deploy lock again. See the module comment.
      cursor: null,
      hint: `${withheld} of ${failures.length} failures were withheld to stay within the response budget. Do not call deploy_validate again to see them — that starts another validation. Call get_deploy_status with deployId "${deployId}", which pages the same list for one API call.`,
    }),
    input.apiCalls,
  );
}

function nextStepFor(
  done: boolean,
  success: boolean,
  deployId: string,
  waitSeconds: number,
): string {
  if (!done) {
    // Row 14: running out of `wait` is a result, not an error.
    return `Still running after ${waitSeconds}s; this is not a failure. Call get_deploy_status with deployId "${deployId}" in a minute or two.`;
  }
  return success
    ? 'The validation passed. Nothing was deployed — run your real deploy separately when you are ready.'
    : `The validation failed. Fix the listed failures, then validate again. Call get_deploy_status with deployId "${deployId}" for the full failure list.`;
}

function baseData(input: CommonInput): Record<string, unknown> {
  return {
    deployId: input.started.deployId,
    // Restated in the payload as well as guaranteed by the type: the model
    // relays this to a user, and "check-only" is the word that matters.
    checkOnly: true,
    sourcePath: input.sourcePath,
    componentCount: input.started.componentCount,
    ...(input.org.headroomUnavailable === null
      ? {}
      : { apiBudgetUnknown: input.org.headroomUnavailable }),
  };
}
