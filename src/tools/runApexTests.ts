/**
 * `run_apex_tests` — Tier 1. DESIGN.md §8.1, §9.2, §11 rows 12–14.
 *
 * Enqueues an **asynchronous** Apex test run and reports on it. It is Tier 1
 * rather than Tier 0 because enqueuing async Apex consumes the org's daily async
 * execution budget and competes with everything else queued there — a side
 * effect on a shared resource, even though nothing is written.
 *
 * ### The shape of the answer
 *
 * A failing run is the hostile case: hundreds of failing methods, each with a
 * message and an Apex stack trace. So this tool follows `deploy.ts`'s precedent
 * exactly — **failures first, successes as a count, stack traces dropped** — and
 * pages the failures through the same budgeted pager `soql_query` uses.
 *
 * ### `testRunId` enqueues nothing
 *
 * Passing `testRunId` puts this tool in read mode: it reads the run's status and
 * failures and starts nothing. That is what makes paging safe here where it is
 * unsafe in `deploy_validate` — a second page must never be a second run.
 */

import { z } from 'zod';

import { parseCursor, type SoqlCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import {
  APEX_TEST_LEVELS,
  MAX_TEST_CLASSES,
  MAX_TEST_SUITES,
  assertTestRunId,
  buildEnqueueRequest,
  isTerminalStatus,
  testFailureQuery,
  testRunResultQuery,
  toTestFailure,
  toTestRunSummary,
  type ApexTestFailure,
  type ApexTestRunSummary,
} from '../salesforce/apexTests.js';
import {
  MAX_WAIT_SECONDS,
  clampWaitSeconds,
  pollUntilDone,
  withRateLimitRetry,
  type PollClock,
} from '../salesforce/polling.js';
import { runPagedQuery } from '../salesforce/query.js';
import type { ToolDefinition } from '../server/registry.js';
import {
  clampNextStep,
  cursorFor,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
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
  'Run Apex tests in an org and report which ones failed. To find out what test classes exist, use list_apex_classes first — this tool does not discover them. To check code coverage, read the org://coverage resource, which costs no tool call.',
  'Costs one API call to enqueue, one per poll, and one per page of failures. It consumes the org’s daily asynchronous Apex budget and queues behind whatever else is running there.',
  `Returns a budget-bounded page: failing methods first with class, method and message, passing methods only as a count, and Apex stack traces dropped entirely. By default it returns a testRunId immediately; pass wait (seconds, ceiling ${MAX_WAIT_SECONDS}) to poll with backoff.`,
  `Cheaper path: name the classes you actually changed. testLevel RunLocalTests runs every test in the org’s own namespace and takes minutes to hours; RunSpecifiedTests with classNames takes seconds. At most ${MAX_TEST_CLASSES} classes and ${MAX_TEST_SUITES} suites per run.`,
  'To fetch results later, call this tool again with testRunId and nothing else — that reads the existing run and enqueues nothing. Pass the cursor from meta.truncation the same way to page the remaining failures.',
  'Naming classes together with testLevel RunLocalTests or RunAllTestsInOrg is rejected with INVALID_ARGUMENT rather than silently running every test in the org. An unknown testRunId returns NOT_FOUND naming the org, because the usual cause is the right id against the wrong org.',
  'An org at or above 95% of its daily API requests returns API_LIMIT_EXHAUSTED with the figures; a production org returns PRODUCTION_WRITE_NOT_ALLOWED unless the server was started with --allow-production-write.',
].join(' ');

const schema = {
  classNames: z
    .array(z.string().min(1))
    .max(MAX_TEST_CLASSES)
    .optional()
    .describe(
      `Apex test class names to run, at most ${MAX_TEST_CLASSES}. Get them from list_apex_classes. Only valid with testLevel RunSpecifiedTests, which is the default when you name any.`,
    ),
  suiteNames: z
    .array(z.string().min(1))
    .max(MAX_TEST_SUITES)
    .optional()
    .describe(
      `Apex test suite names to run, at most ${MAX_TEST_SUITES}. Same rules as classNames.`,
    ),
  testLevel: z
    .enum(APEX_TEST_LEVELS)
    .optional()
    .describe(
      'RunSpecifiedTests (default when classNames or suiteNames are given), RunLocalTests (every test in this org’s namespace — minutes to hours), or RunAllTestsInOrg (including managed packages). The last two reject classNames rather than ignoring them.',
    ),
  testRunId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'An existing run to read instead of starting a new one, 15 or 18 characters beginning 707. Passing this enqueues nothing and must not be combined with classNames, suiteNames or testLevel.',
    ),
  wait: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `Seconds to poll before returning whatever the run has reached. Default 0: a new run returns its testRunId immediately, and a testRunId you passed in is read once. Ceiling ${MAX_WAIT_SECONDS}; larger values are clamped, not refused. Running out of wait is not an error.`,
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

type Args = {
  classNames?: string[] | undefined;
  suiteNames?: string[] | undefined;
  testLevel?: (typeof APEX_TEST_LEVELS)[number] | undefined;
  testRunId?: string | undefined;
  wait?: number | undefined;
  cursor?: string | undefined;
  targetOrg?: string | undefined;
};

export function runApexTestsTool(ctx: WriteToolContext): ToolDefinition {
  return defineWriteTool(ctx, {
    name: 'run_apex_tests',
    tier: SafetyTier.SideEffecting,
    title: 'Run Apex tests',
    description: DESCRIPTION,
    schema,
    async body({ args, org, ctx: inner, invocation }) {
      const clock: PollClock = { now: inner.now, sleep: inner.sleep };
      const resuming = assertOneMode(args);

      let apiCalls = 0;
      let testRunId: string;

      if (resuming) {
        // Read mode. Nothing is enqueued, which is what makes paging safe.
        testRunId = args.testRunId as string;
        assertTestRunId(testRunId);
      } else {
        const request = buildEnqueueRequest({
          ...(args.classNames === undefined ? {} : { classNames: args.classNames }),
          ...(args.suiteNames === undefined ? {} : { suiteNames: args.suiteNames }),
          ...(args.testLevel === undefined ? {} : { testLevel: args.testLevel }),
        });
        const started = await guardRateLimit(org, () =>
          withRateLimitRetry({
            clock,
            signal: invocation.signal,
            operation: () => org.write.enqueueApexTests(request),
          }),
        );
        apiCalls += 1;
        testRunId = started.testRunId;
        assertTestRunId(testRunId);
      }

      const waitSeconds = clampWaitSeconds(args.wait);

      // A run that was only just enqueued and is not being waited on costs
      // nothing more: the org has not even created the result row yet.
      if (!resuming && waitSeconds === 0) {
        return justEnqueued({ testRunId, org, apiCalls });
      }

      const poll = await pollUntilDone<unknown>({
        clock,
        deadlineAt: inner.now() + waitSeconds * 1_000,
        signal: invocation.signal,
        check: async () => {
          apiCalls += 1;
          const result = await guardRateLimit(org, () =>
            withRateLimitRetry({
              clock,
              signal: invocation.signal,
              operation: () => org.connection.toolingQuery<unknown>(testRunResultQuery(testRunId)),
            }),
          );
          return Array.isArray(result.records) ? (result.records[0] ?? null) : null;
        },
        // A missing row is "not started yet", not "done". Salesforce creates the
        // ApexTestRunResult when the job begins, so an immediate poll after an
        // enqueue legitimately sees nothing.
        isDone: (row) => row !== null && isTerminalStatus(toTestRunSummary(row, testRunId).status),
        onProgress: (row, attempt) => {
          const summary = row === null ? null : toTestRunSummary(row, testRunId);
          invocation.reportProgress({
            progress: attempt,
            message:
              summary === null
                ? `Test run ${testRunId}: queued, not started yet.`
                : `Test run ${testRunId}: ${summary.status}, ${summary.methodsCompleted}/${summary.methodsEnqueued} methods, ${summary.methodsFailed} failed.`,
          });
        },
      });

      if (poll.value === null) {
        // Read mode found no such run at all; a run we enqueued ourselves simply
        // has not started. The two cases must not share a message.
        if (resuming) throw notFound(testRunId, org.summary.alias);
        return justEnqueued({ testRunId, org, apiCalls });
      }

      const summary = toTestRunSummary(poll.value, testRunId);
      return withFailures({ summary, org, ctx: inner, args, apiCalls, waitSeconds });
    },
  });
}

/**
 * Refuses a call that is both a new run and a lookup.
 *
 * @returns `true` when this call reads an existing run.
 * @throws SfMcpError `INVALID_ARGUMENT` when the two modes are mixed.
 */
function assertOneMode(args: Args): boolean {
  if (args.testRunId === undefined) return false;

  const alsoNaming = [
    args.classNames === undefined ? null : 'classNames',
    args.suiteNames === undefined ? null : 'suiteNames',
    args.testLevel === undefined ? null : 'testLevel',
  ].filter((name): name is string => name !== null);

  if (alsoNaming.length === 0) return true;

  throw new SfMcpError(
    'INVALID_ARGUMENT',
    `testRunId reads an existing run, but ${alsoNaming.join(' and ')} would start a new one. Refusing rather than guessing which you meant — one of the two answers costs the org another test run.`,
    `Pass testRunId "${args.testRunId}" on its own to read that run, or drop testRunId to start a new one.`,
  );
}

async function guardRateLimit<T>(org: WriteOrgSession, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (isRateLimited(cause)) throw rateLimitExhausted(cause, org.headroom);
    throw cause;
  }
}

/** Enqueued and not waited on: the id, and how to come back for the answer. */
function justEnqueued(input: {
  testRunId: string;
  org: WriteOrgSession;
  apiCalls: number;
}): ToolOutcome<Record<string, unknown>> {
  const data = {
    testRunId: input.testRunId,
    enqueued: true,
    status: 'Queued',
    done: false,
    failures: [] as ApexTestFailure[],
    failureCount: 0,
    ...budgetNote(input.org),
    nextStep: clampNextStep(
      `The run is queued. Call run_apex_tests again with testRunId "${input.testRunId}" and nothing else to read the result — that enqueues nothing. Pass \`wait\` instead if you would rather have the answer in one call.`,
    ),
  };
  return pageOutcome(data, 'failures', null, input.apiCalls);
}

/**
 * The status plus a budget-bounded page of failing methods.
 *
 * Failures are only queried when there are some: a passing run needs no second
 * API call to prove it, and `methodsFailed` already says so.
 */
async function withFailures(input: {
  summary: ApexTestRunSummary;
  org: WriteOrgSession;
  ctx: ToolContext;
  args: Args;
  apiCalls: number;
  waitSeconds: number;
}): Promise<ToolOutcome<Record<string, unknown>>> {
  const { summary, org, ctx } = input;
  const expectFailures = summary.methodsFailed > 0 || summary.status === 'Failed';

  if (!expectFailures) {
    return pageOutcome(
      {
        ...summary,
        enqueued: input.args.testRunId === undefined,
        failures: [] as ApexTestFailure[],
        failureCount: 0,
        ...budgetNote(org),
        nextStep: clampNextStep(nextStepFor(summary, 0, input.waitSeconds)),
      },
      'failures',
      null,
      input.apiCalls,
    );
  }

  // The cursor is bound to the *result set*, not to the arguments that produced
  // it: a page-two call names only testRunId, so hashing the original
  // classNames would invalidate every cursor this tool ever issues.
  const cursorArgs = resultSetArgs(summary.testRunId, input.args.targetOrg);
  const resume = readCursor(input.args.cursor, cursorArgs, org.orgId18, ctx.now());

  // Reserve room for the run summary and the narrative fields before the
  // failure page is filled. Without it the runtime's fit-proof sheds trailing
  // failures *after* this cursor was computed, and the walk below silently
  // loses them — which is exactly what the round-trip test caught.
  const writer = createWriter<ApexTestFailure>(ctx, org.summary, writeDataReserve({ ...summary }));
  const page = await runPagedQuery<ApexTestFailure>({
    connection: org.connection,
    soql: testFailureQuery(summary.testRunId),
    api: 'tooling',
    // The token budget is the real bound here; this cap only stops a
    // pathological run from walking thousands of batches in one call.
    maxRows: 2_000,
    writer,
    project: toTestFailure,
    resume,
  });

  const apiCalls = input.apiCalls + page.apiCalls;
  const withheld = Math.max(0, page.totalSize - page.scannedSoFar);
  const data = {
    ...summary,
    enqueued: input.args.testRunId === undefined,
    failures: page.rows,
    failureCount: page.totalSize,
    ...budgetNote(org),
    nextStep: clampNextStep(nextStepFor(summary, page.totalSize, input.waitSeconds)),
  };

  if (page.nextState === null || withheld === 0) {
    return pageOutcome(data, 'failures', null, apiCalls);
  }

  return pageOutcome(
    data,
    'failures',
    truncationNote({
      returned: page.rows.length,
      withheld,
      reason: 'token-budget',
      cursor: cursorFor({
        kind: 'soql',
        orgId18: org.orgId18,
        state: page.nextState,
        args: cursorArgs,
        now: ctx.now(),
      }),
      hint: `${withheld} of ${page.totalSize} failing test methods were withheld to stay within the response budget. Failures in the same class usually share one cause, so fixing what is here often clears the rest — re-running is generally better than paging. To page anyway, call run_apex_tests with testRunId "${summary.testRunId}", this cursor, and no class or suite names; that enqueues nothing.`,
    }),
    apiCalls,
  );
}

/** What a page-two call must look like, and therefore what the cursor is bound to. */
function resultSetArgs(testRunId: string, targetOrg: string | undefined): Record<string, unknown> {
  return { testRunId, ...(targetOrg === undefined ? {} : { targetOrg }) };
}

function readCursor(
  cursor: string | undefined,
  params: Record<string, unknown>,
  orgId18: string,
  now: number,
): SoqlCursorState | null {
  if (cursor === undefined) return null;
  return parseCursor({ cursor, expectedKind: 'soql', orgId18, params, now });
}

function nextStepFor(
  summary: ApexTestRunSummary,
  failureCount: number,
  waitSeconds: number,
): string {
  if (!summary.done) {
    // Row 14: running out of `wait` is a result, not an error.
    return `Still ${summary.status} after ${waitSeconds}s; this is not a failure. Call run_apex_tests again with testRunId "${summary.testRunId}" and nothing else to read the result.`;
  }
  if (failureCount === 0) {
    return `All ${summary.methodsPassed} test method(s) passed. Nothing to fix.`;
  }
  return `${failureCount} of ${summary.methodsCompleted} test method(s) failed. Fix them and run the same classes again — the passing ${summary.methodsPassed} are reported as a count only, deliberately.`;
}

function budgetNote(org: WriteOrgSession): Record<string, unknown> {
  return org.headroomUnavailable === null ? {} : { apiBudgetUnknown: org.headroomUnavailable };
}

function notFound(testRunId: string, alias: string): SfMcpError {
  return new SfMcpError(
    'NOT_FOUND',
    `Org "${alias}" has no Apex test run with id ${testRunId}.`,
    'Test run ids are per-org, so the usual cause is the right id against the wrong org: check targetOrg. Run the tests again without testRunId to get a fresh id.',
  );
}
