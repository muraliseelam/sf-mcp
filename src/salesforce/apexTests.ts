/**
 * Apex test runs: enqueue request, status queries, and result shaping.
 * DESIGN.md §9.2.
 *
 * The scenario this module is shaped around is a run that fails badly: several
 * hundred failing methods, each with a message and an Apex stack trace. Serialised
 * whole, one such run is hundreds of kilobytes and the answer to "what broke"
 * arrives after the budget has already gone.
 *
 * So the same rule `deploy.ts` follows applies here, for the same reason:
 * **failures first, successes as a count, stack traces dropped.** A stack trace
 * is usually longer than the message and rarely says anything the class name and
 * method name did not; the org still has it if a human wants it.
 *
 * Pure. Every query below is issued by the tool through the *read* connection —
 * the only thing this server writes is the enqueue itself.
 */

import { SfMcpError } from '../errors.js';
import { escapeSoqlString } from '../soql/guard.js';
import { normalizeNames } from './deployRequest.js';

/**
 * Test levels an async run accepts.
 *
 * `NoTestRun` is deliberately absent: it is meaningful for a deploy, and
 * meaningless for a tool whose entire purpose is running tests.
 */
export const APEX_TEST_LEVELS = ['RunSpecifiedTests', 'RunLocalTests', 'RunAllTestsInOrg'] as const;
export type ApexTestLevel = (typeof APEX_TEST_LEVELS)[number];

/** Classes per run. Beyond this, `RunLocalTests` is the honest request. */
export const MAX_TEST_CLASSES = 50;
/** Suites per run. */
export const MAX_TEST_SUITES = 20;

/**
 * An async test run id is the `AsyncApexJob` id, which always begins `707`.
 * Checking the shape turns an opaque org-side error into a fixable one.
 */
const TEST_RUN_ID = /^707[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

/** Statuses after which nothing further will happen. */
export const TERMINAL_TEST_STATUSES = ['Completed', 'Failed', 'Aborted', 'Skipped'] as const;

export interface EnqueueApexTestsRequest {
  /**
   * One entry per class, which is the shape that answers.
   *
   * `runTestsAsynchronous` also accepts a comma-separated `classNames` string, and
   * that form is what this server sent until finding 11 was traced to it. Measured on
   * 2026-09-19 against a scratch org with no Apex in it, for a class that does not
   * exist: `{ classNames: "NoSuchTestClass", testLevel: "RunSpecifiedTests" }` never
   * answered at all — still open at 150 s — while
   * `{ tests: [{ className: "NoSuchTestClass" }], … }` was refused in 1.2 s with
   * `INVALID_INPUT`. Same org, same connection, same library, one request shape apart.
   *
   * So a typo in a class name used to hang the caller for as long as it was willing
   * to wait. It now comes back as an error, which is what every other bad name does.
   */
  tests?: { className: string }[];
  suiteNames?: string;
  testLevel: ApexTestLevel;
}

export interface EnqueueApexTestsInput {
  classNames?: readonly string[] | undefined;
  suiteNames?: readonly string[] | undefined;
  testLevel?: ApexTestLevel | undefined;
}

/**
 * Builds the enqueue request, refusing combinations the org would silently
 * reinterpret.
 *
 * The silent reinterpretation is the point. Salesforce accepts `testLevel:
 * "RunLocalTests"` together with `classNames`, ignores the class names, and runs
 * every local test — which on a large org is an hour of async Apex nobody asked
 * for. Refusing costs the caller one corrected call; accepting costs the org an
 * hour.
 *
 * @throws SfMcpError `INVALID_ARGUMENT` naming the contradiction and the fix.
 */
export function buildEnqueueRequest(input: EnqueueApexTestsInput): EnqueueApexTestsRequest {
  const classNames = normalizeNames(input.classNames);
  const suiteNames = normalizeNames(input.suiteNames);
  const named = classNames.length + suiteNames.length;
  const testLevel: ApexTestLevel =
    input.testLevel ?? (named > 0 ? 'RunSpecifiedTests' : 'RunLocalTests');

  if (testLevel === 'RunSpecifiedTests' && named === 0) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      'testLevel "RunSpecifiedTests" needs classNames or suiteNames, and neither was given, so there is nothing to run.',
      'Pass classNames with the test classes you want, for example classNames: ["AccountServiceTest"]. To run every test defined in this org’s own namespace, pass testLevel "RunLocalTests" and no names.',
    );
  }
  if (testLevel !== 'RunSpecifiedTests' && named > 0) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      `testLevel "${testLevel}" ignores classNames and suiteNames, so this run would execute a different set of tests than the ${named} you named — on a large org, every local test rather than yours.`,
      'Pass testLevel "RunSpecifiedTests" to run exactly the classes you named, or drop classNames and suiteNames if a full run is what you meant.',
    );
  }
  if (classNames.length > MAX_TEST_CLASSES) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      `classNames lists ${classNames.length} classes, above the limit of ${MAX_TEST_CLASSES} this server accepts in one run.`,
      `Run at most ${MAX_TEST_CLASSES} classes per call, or pass testLevel "RunLocalTests" with no names if you meant the whole suite.`,
    );
  }
  if (suiteNames.length > MAX_TEST_SUITES) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      `suiteNames lists ${suiteNames.length} suites, above the limit of ${MAX_TEST_SUITES} this server accepts in one run.`,
      `Run at most ${MAX_TEST_SUITES} suites per call.`,
    );
  }

  return {
    ...(classNames.length > 0 ? { tests: classNames.map((className) => ({ className })) } : {}),
    ...(suiteNames.length > 0 ? { suiteNames: suiteNames.join(',') } : {}),
    testLevel,
  };
}

/**
 * Validates a caller-supplied test run id.
 *
 * @throws SfMcpError `INVALID_ARGUMENT` when it is not an `AsyncApexJob` id.
 */
export function assertTestRunId(testRunId: string): void {
  if (TEST_RUN_ID.test(testRunId)) return;
  throw new SfMcpError(
    'INVALID_ARGUMENT',
    `"${testRunId}" is not an Apex test run id. Test run ids are 15 or 18 characters and begin with 707.`,
    'Take the id from the testRunId field of a previous run_apex_tests call, not from a deploy id (those begin 0Af).',
  );
}

// --- Status ------------------------------------------------------------------

/**
 * The run's own summary row.
 *
 * Queried by `AsyncApexJobId` rather than `Id`, because the id the Tooling API
 * hands back from `runTestsAsynchronous` is the *job* id, not the
 * `ApexTestRunResult` id. Querying the wrong one returns zero rows and looks
 * exactly like "that run does not exist".
 */
export function testRunResultQuery(testRunId: string): string {
  return (
    'SELECT AsyncApexJobId, Status, ClassesEnqueued, ClassesCompleted, MethodsEnqueued, ' +
    'MethodsCompleted, MethodsFailed, StartTime, EndTime, TestTime ' +
    `FROM ApexTestRunResult WHERE AsyncApexJobId = '${escapeSoqlString(testRunId)}' LIMIT 1`
  );
}

/**
 * Failing methods, ordered so paging is stable and repeatable.
 *
 * `CompileFail` is included with `Fail`: a class that would not compile is the
 * most actionable failure there is, and omitting it would report a run as
 * having no failures when nothing ran at all.
 */
export function testFailureQuery(testRunId: string): string {
  return (
    'SELECT ApexClass.Name, MethodName, Outcome, Message ' +
    `FROM ApexTestResult WHERE AsyncApexJobId = '${escapeSoqlString(testRunId)}' ` +
    "AND Outcome IN ('Fail', 'CompileFail') ORDER BY ApexClass.Name, MethodName"
  );
}

export interface ApexTestRunSummary {
  testRunId: string;
  status: string;
  done: boolean;
  classesEnqueued: number;
  classesCompleted: number;
  methodsEnqueued: number;
  methodsCompleted: number;
  methodsFailed: number;
  /** Completed minus failed. The successes, as a count (see the module comment). */
  methodsPassed: number;
  startTime?: string;
  endTime?: string;
  /** Milliseconds of Apex execution, as the org measured it. */
  testTimeMs?: number;
}

/**
 * Normalises the run row.
 *
 * Every field is read defensively: this row comes from a Tooling API object
 * whose columns Salesforce has changed between releases, and a summary reporting
 * `methodsFailed: NaN` would be worse than one reporting zero.
 */
export function toTestRunSummary(raw: unknown, testRunId: string): ApexTestRunSummary {
  const row = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const status = stringOr(row['Status'], 'Unknown');
  const methodsCompleted = numberOr(row['MethodsCompleted'], 0);
  const methodsFailed = numberOr(row['MethodsFailed'], 0);

  const summary: ApexTestRunSummary = {
    testRunId,
    status,
    done: isTerminalStatus(status),
    classesEnqueued: numberOr(row['ClassesEnqueued'], 0),
    classesCompleted: numberOr(row['ClassesCompleted'], 0),
    methodsEnqueued: numberOr(row['MethodsEnqueued'], 0),
    methodsCompleted,
    methodsFailed,
    // Clamped at zero: a `MethodsFailed` larger than `MethodsCompleted` is not
    // supposed to happen, and a negative pass count would read as nonsense.
    methodsPassed: Math.max(0, methodsCompleted - methodsFailed),
  };

  const startTime = row['StartTime'];
  if (typeof startTime === 'string' && startTime.length > 0) summary.startTime = startTime;
  const endTime = row['EndTime'];
  if (typeof endTime === 'string' && endTime.length > 0) summary.endTime = endTime;
  const testTime = row['TestTime'];
  if (typeof testTime === 'number' && Number.isFinite(testTime)) summary.testTimeMs = testTime;

  return summary;
}

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_TEST_STATUSES as readonly string[]).includes(status);
}

export interface ApexTestFailure {
  className: string;
  methodName: string;
  outcome: string;
  message: string;
}

/**
 * One failing method, without its stack trace.
 *
 * A failure whose message is empty is still emitted, with the outcome standing
 * in for it: `CompileFail` with no message still tells a reader the class did
 * not compile, which is the opposite of the deploy case where a message-less
 * component failure carries nothing at all.
 */
export function toTestFailure(raw: unknown): ApexTestFailure {
  const row = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const apexClass = row['ApexClass'];
  const className =
    typeof apexClass === 'object' && apexClass !== null
      ? stringOr((apexClass as Record<string, unknown>)['Name'], 'Unknown')
      : 'Unknown';

  const outcome = stringOr(row['Outcome'], 'Fail');
  return {
    className,
    methodName: stringOr(row['MethodName'], 'unknown'),
    outcome,
    message: stringOr(row['Message'], `The org reported outcome ${outcome} with no message.`),
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}
