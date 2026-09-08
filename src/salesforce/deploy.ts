/**
 * Deploy status, failures first. DESIGN.md §9.2.
 *
 * The shape of this module is set by one scenario: a failed deploy with 4,000
 * component successes and 3 errors. Serialised in the order the Metadata API
 * returns it, the budget is spent entirely on the successes and the answer to
 * "why did my deploy fail" does not appear at all.
 *
 * So failures come first, successes are a count, and the count is enough —
 * nobody debugging a deploy needs the list of things that worked.
 *
 * Pure. The API call lives in the tool.
 */

import type { DeployMessage, DeployStatusResult, DeployTestFailure } from './orgProvider.js';

export interface ComponentFailure {
  kind: 'component';
  componentType: string;
  fullName: string;
  problem: string;
  problemType?: string;
  /** Present for Apex and metadata with a source position. */
  line?: number;
  column?: number;
}

export interface TestFailure {
  kind: 'test';
  className: string;
  methodName: string;
  message: string;
}

export type DeployFailure = ComponentFailure | TestFailure;

export interface DeploySummary {
  deployId: string;
  status: string;
  done: boolean;
  success: boolean;
  componentsTotal: number;
  componentsDeployed: number;
  componentErrors: number;
  testsTotal: number;
  testsCompleted: number;
  testErrors: number;
  createdDate?: string;
  completedDate?: string;
  /** The org's own top-level message, when it gave one. */
  errorMessage?: string;
  /** Successes are a number on purpose; see the module comment. */
  componentSuccessCount: number;
  /**
   * True when this deployment was a validation and persisted nothing.
   *
   * Reported whenever the org says so, because a deploy id alone does not tell
   * a reader whether the org changed — and "did this actually deploy" is the
   * first question anyone asks about one.
   */
  checkOnly?: boolean;
}

export function toDeploySummary(result: DeployStatusResult, requestedId: string): DeploySummary {
  const summary: DeploySummary = {
    deployId: typeof result.id === 'string' && result.id.length > 0 ? result.id : requestedId,
    status: typeof result.status === 'string' ? result.status : 'Unknown',
    done: result.done === true,
    success: result.success === true,
    componentsTotal: numberOr(result.numberComponentsTotal, 0),
    componentsDeployed: numberOr(result.numberComponentsDeployed, 0),
    componentErrors: numberOr(result.numberComponentErrors, 0),
    testsTotal: numberOr(result.numberTestsTotal, 0),
    testsCompleted: numberOr(result.numberTestsCompleted, 0),
    testErrors: numberOr(result.numberTestErrors, 0),
    componentSuccessCount: countOf(result.details?.componentSuccesses),
  };
  if (typeof result.checkOnly === 'boolean') summary.checkOnly = result.checkOnly;
  if (typeof result.createdDate === 'string') summary.createdDate = result.createdDate;
  if (typeof result.completedDate === 'string') summary.completedDate = result.completedDate;
  if (typeof result.errorMessage === 'string' && result.errorMessage.length > 0) {
    summary.errorMessage = result.errorMessage;
  }
  return summary;
}

/**
 * Every failure, component failures before test failures.
 *
 * That order is not arbitrary: a component failure usually *causes* the test
 * failures beneath it, so a truncated list that keeps the component errors keeps
 * the cause, while one that keeps the test errors keeps the symptoms.
 */
export function collectFailures(result: DeployStatusResult): readonly DeployFailure[] {
  const failures: DeployFailure[] = [];

  for (const message of arrayOf(result.details?.componentFailures)) {
    const failure = toComponentFailure(message);
    if (failure !== null) failures.push(failure);
  }
  for (const message of arrayOf(result.details?.runTestResult?.failures)) {
    const failure = toTestFailure(message);
    if (failure !== null) failures.push(failure);
  }
  return failures;
}

/**
 * A failure with no `problem` text is dropped.
 *
 * It carries no information a model can act on, and emitting it would spend
 * budget that a real failure needs. The count in the summary still reflects it,
 * so nothing goes missing silently.
 */
function toComponentFailure(raw: unknown): ComponentFailure | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const message = raw as Partial<DeployMessage>;
  const problem = message.problem;
  if (typeof problem !== 'string' || problem.length === 0) return null;

  const failure: ComponentFailure = {
    kind: 'component',
    componentType: stringOr(message.componentType, 'Unknown'),
    fullName: stringOr(message.fullName ?? message.fileName, 'unknown'),
    problem,
  };
  if (typeof message.problemType === 'string') failure.problemType = message.problemType;
  if (typeof message.lineNumber === 'number' && Number.isFinite(message.lineNumber)) {
    failure.line = message.lineNumber;
  }
  if (typeof message.columnNumber === 'number' && Number.isFinite(message.columnNumber)) {
    failure.column = message.columnNumber;
  }
  return failure;
}

/**
 * Test failures carry the message but **not** the stack trace.
 *
 * An Apex stack trace is frequently longer than the message and rarely tells a
 * model anything the class and method name did not. The trace is available from
 * the org if a human needs it.
 */
function toTestFailure(raw: unknown): TestFailure | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const message = raw as Partial<DeployTestFailure>;
  const text = message.message;
  if (typeof text !== 'string' || text.length === 0) return null;

  return {
    kind: 'test',
    className: stringOr(message.name, 'Unknown'),
    methodName: stringOr(message.methodName, 'unknown'),
    message: text,
  };
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

function countOf(value: unknown): number {
  return arrayOf(value).length;
}

function numberOr(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? (value as number) : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}
