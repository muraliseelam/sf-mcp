/**
 * Anonymous Apex results, reduced. DESIGN.md §8.4, §9.2.
 *
 * Two scenarios set the shape of this module, and they are not the same
 * scenario even though both are "it didn't work":
 *
 *  - **It did not compile.** Nothing ran. The fix is a syntax correction, and
 *    the only thing worth returning is the compiler's problem and where it is.
 *  - **It compiled and threw.** It *ran*, possibly to partial effect. The fix is
 *    a logic correction, and the caller needs the exception and a stack.
 *
 * Conflating them sends a model to the wrong fix, so the outcome type keeps them
 * apart by construction: the compile fields and the runtime fields never both
 * appear.
 *
 * The third scenario is the one this module spends most of its length on: the
 * org said something we cannot read. Then the honest answer is neither of the
 * above — and in particular, a response we cannot parse must never be reported
 * as "did not compile", because "did not compile" means *nothing ran* and we do
 * not know that.
 *
 * Pure. The org call lives in the adapter.
 */

import { SfMcpError } from '../errors.js';
import type { RawExecuteAnonymousResult } from './orgProvider.js';

/**
 * Longest body this tool accepts, in characters.
 *
 * This is not a governor limit; it follows from §8.4. The change plan must
 * contain the body **verbatim**, because there is no summary of arbitrary Apex
 * honest enough to approve, and the plan must fit the response budget. At the
 * estimator's 3.4 bytes per token (`BYTES_PER_TOKEN`), an ASCII body of this
 * size counts as 2,942 tokens, which leaves room for the plan, the effects and
 * the envelope inside the 6,000-token default. That is the estimator's figure,
 * not a measured one; see the tokenizer-validation change.
 *
 * A body larger than this is a class. The tool description says to deploy it and
 * validate it with `deploy_validate` instead.
 */
export const MAX_APEX_BODY_CHARS = 10_000;

/**
 * Stack frames kept before the rest become a count.
 *
 * The same reduction `deploy.ts` performs on component failures, for the same
 * reason: past the first handful of frames, budget spent on the stack is budget
 * not spent on the message, and the message is what names the bug.
 */
export const MAX_STACK_FRAMES = 12;

/** Longest single frame kept, in characters. A frame is short unless it is junk. */
export const MAX_STACK_FRAME_CHARS = 200;

/** Longest compile problem or exception message copied into `data`. */
export const MAX_APEX_MESSAGE_CHARS = 1_000;

/**
 * One execution, as this server reports it.
 *
 * The compile fields and the runtime fields are mutually exclusive; see the
 * module comment.
 */
export interface AnonymousApexOutcome {
  /** False means **nothing ran**. That is the whole weight this field carries. */
  compiled: boolean;
  succeeded: boolean;

  /** Compile path only. */
  compileProblem?: string;
  line?: number;
  column?: number;

  /** Runtime path only. */
  exceptionMessage?: string;
  stackFrames?: readonly string[];
  /** Frames dropped by {@link MAX_STACK_FRAMES}, so a deep stack says so. */
  stackFramesOmitted?: number;

  /**
   * Set when the code demonstrably ran but the org did not say whether it
   * worked.
   *
   * Reported rather than guessed at, and reported as a *fact about the response*
   * rather than as a failure: the difference between "your code failed" and "we
   * cannot tell whether your code failed, and it did run" is the difference
   * between a model retrying and a model checking the org first.
   */
  outcomeUnknown?: string;

  /** Set when a diagnostic was present but in a shape this server cannot read. */
  diagnosticUnavailable?: string;
}

/**
 * Turns whatever the org sent into an outcome, or refuses to.
 *
 * @throws SfMcpError `UPSTREAM_ERROR` when the response does not say whether the
 *         body compiled. That is the one thing this server cannot guess at: the
 *         answer decides whether the caller's code touched the org at all.
 */
export function normalizeExecuteAnonymous(raw: unknown): AnonymousApexOutcome {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SfMcpError(
      'UPSTREAM_ERROR',
      `The org's execute-anonymous response was ${describeShape(raw)} rather than a result object, so this server cannot tell you whether your code ran.`,
      'Check the org is reachable with `sf org display`. Before running the block again, check the org for any effect the first attempt may have had.',
    );
  }

  const result = raw as RawExecuteAnonymousResult;
  const compiled = readBoolean(result.compiled);

  if (compiled === undefined) {
    // Deliberately not defaulted to `false`. `compiled: false` is a positive
    // claim that nothing ran, and inventing it after a block that may have
    // inserted a thousand records is the worst wrong answer available here.
    throw new SfMcpError(
      'UPSTREAM_ERROR',
      "The org's execute-anonymous response did not say whether the block compiled, so this server cannot tell you whether your code ran.",
      'Check the org for any effect this may have had before running the block again. `sf apex run` against the same org will show the raw response.',
    );
  }

  const diagnostic = firstDiagnostic(result.diagnostic);

  if (!compiled) {
    // Nothing ran, so `success` is not consulted at all: an org that reported
    // `success: true` alongside a compile failure would be describing something
    // that did not happen.
    return withOptional(
      { compiled: false, succeeded: false },
      {
        compileProblem: clamp(diagnostic?.compileProblem, MAX_APEX_MESSAGE_CHARS),
        line: diagnostic?.lineNumber,
        column: diagnostic?.columnNumber,
        diagnosticUnavailable: diagnosticNote(result.diagnostic, diagnostic),
      },
    );
  }

  const succeeded = readBoolean(result.success);
  if (succeeded === undefined) {
    return withOptional(
      { compiled: true, succeeded: false },
      {
        outcomeUnknown:
          'The org did not say whether the execution succeeded. The block compiled, so it did run — check the org before running it again.',
        diagnosticUnavailable: diagnosticNote(result.diagnostic, diagnostic),
      },
    );
  }

  if (succeeded) {
    return withOptional(
      { compiled: true, succeeded: true },
      { diagnosticUnavailable: diagnosticNote(result.diagnostic, diagnostic) },
    );
  }

  const stack = reduceStackTrace(diagnostic?.exceptionStackTrace);
  return withOptional(
    { compiled: true, succeeded: false },
    {
      exceptionMessage: clamp(diagnostic?.exceptionMessage, MAX_APEX_MESSAGE_CHARS),
      stackFrames: stack.frames.length > 0 ? stack.frames : undefined,
      stackFramesOmitted: stack.omitted > 0 ? stack.omitted : undefined,
      diagnosticUnavailable: diagnosticNote(result.diagnostic, diagnostic),
    },
  );
}

/** The next step for one outcome. Different per branch; that is the point. */
export function nextStepFor(outcome: AnonymousApexOutcome): string {
  if (!outcome.compiled) {
    const at =
      outcome.line === undefined
        ? ''
        : ` at line ${outcome.line}${outcome.column === undefined ? '' : `, column ${outcome.column}`}`;
    return `The block did not compile${at}, so nothing ran and the org is unchanged. Fix the syntax and call again — you will need a fresh confirmation token, because the code you are confirming has changed.`;
  }
  if (outcome.outcomeUnknown !== undefined) {
    return 'The block compiled and ran, but the org did not report the outcome. Query the org to see what happened before running it again — re-running is not safe until you know.';
  }
  if (!outcome.succeeded) {
    return 'The block compiled and then threw, so it ran and may have had partial effect — anonymous Apex is not transactional across the whole block unless you wrote it that way. Check the org, then fix the logic and confirm again.';
  }
  return 'The block compiled and ran to completion. Anything it changed is committed.';
}

// --- The debug log -----------------------------------------------------------

export interface LogTail {
  text: string;
  /** Bytes removed from the **front**. Zero when the whole log was kept. */
  bytesDropped: number;
}

/**
 * The last `maxBytes` of a debug log, cut at a line boundary.
 *
 * The tail rather than the head, because the exception and the last
 * `System.debug` output — the two things anyone reads a log for — are at the
 * end. A head would reliably return the class-loading preamble.
 *
 * Cutting at a line boundary does two jobs at once: it avoids splitting a
 * multi-byte character, and it avoids handing back a half log line that reads
 * like a complete one.
 *
 * There is no cursor for the dropped portion, deliberately: the only way to get
 * more of this log would be to run the code again, and running Tier 2 code twice
 * to read a log is not a trade this server offers.
 */
export function logTail(log: string, maxBytes: number): LogTail {
  if (maxBytes <= 0) return { text: '', bytesDropped: Buffer.byteLength(log, 'utf8') };

  const buffer = Buffer.from(log, 'utf8');
  if (buffer.length <= maxBytes) return { text: log, bytesDropped: 0 };

  const tail = buffer.subarray(buffer.length - maxBytes);
  const newline = tail.indexOf(0x0a);
  // `+1` drops the newline itself. When there is no newline at all — a log that
  // is one enormous line — the whole tail is kept and the leading replacement
  // character a split code point would produce is stripped below.
  const start = newline === -1 ? 0 : newline + 1;
  const kept = tail.subarray(start);

  return {
    text: kept.toString('utf8').replace(/^�+/, ''),
    bytesDropped: buffer.length - kept.length,
  };
}

// --- Reading a response we do not control ------------------------------------

interface Diagnostic {
  lineNumber?: number;
  columnNumber?: number;
  compileProblem?: string;
  exceptionMessage?: string;
  exceptionStackTrace?: string;
}

/**
 * The first readable diagnostic, or `undefined`.
 *
 * `apex-node` returns an array; the SOAP response underneath it has one result.
 * Anything that is not an array of objects is not guessed at — see
 * {@link diagnosticNote}.
 */
function firstDiagnostic(raw: unknown): Diagnostic | undefined {
  if (!Array.isArray(raw)) return undefined;
  // `Array.isArray` narrows to `any[]`; naming the element type keeps the
  // narrowing below honest rather than letting `any` satisfy `object`.
  for (const entry of raw as readonly unknown[]) {
    if (typeof entry === 'object' && entry !== null) return readDiagnostic(entry);
  }
  return undefined;
}

function readDiagnostic(entry: object): Diagnostic {
  const record = entry as Record<string, unknown>;
  const diagnostic: Diagnostic = {};
  const line = record['lineNumber'];
  const column = record['columnNumber'];
  if (typeof line === 'number' && Number.isFinite(line)) diagnostic.lineNumber = line;
  if (typeof column === 'number' && Number.isFinite(column)) diagnostic.columnNumber = column;
  if (isNonEmptyString(record['compileProblem'])) {
    diagnostic.compileProblem = record['compileProblem'];
  }
  if (isNonEmptyString(record['exceptionMessage'])) {
    diagnostic.exceptionMessage = record['exceptionMessage'];
  }
  if (isNonEmptyString(record['exceptionStackTrace'])) {
    diagnostic.exceptionStackTrace = record['exceptionStackTrace'];
  }
  return diagnostic;
}

/**
 * Says that a diagnostic was there and could not be read.
 *
 * Silence would be a claim that the org sent no detail, which is a different
 * thing and would send a model looking for a bug in its own code rather than
 * reporting one here.
 */
function diagnosticNote(raw: unknown, parsed: Diagnostic | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (parsed !== undefined) return undefined;
  return `The org returned diagnostic detail this server could not read (it was ${describeShape(raw)} rather than a list of diagnostics), so the problem text below may be incomplete.`;
}

/**
 * Frames, reduced to what identifies the code.
 *
 * A Salesforce frame reads `Class.AccountService.recalculate: line 12, column 1`.
 * The column is dropped — it is almost always 1 and never the thing anyone
 * navigates by — and the frame list is capped, with the remainder reported as a
 * count rather than silently disappearing.
 */
export function reduceStackTrace(trace: string | undefined): {
  frames: readonly string[];
  omitted: number;
} {
  if (trace === undefined || trace.length === 0) return { frames: [], omitted: 0 };

  const all = trace
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/,\s*column\s+\d+\s*$/i, '').slice(0, MAX_STACK_FRAME_CHARS));

  return {
    frames: all.slice(0, MAX_STACK_FRAMES),
    omitted: Math.max(0, all.length - MAX_STACK_FRAMES),
  };
}

/**
 * A boolean the org may have spelled as a string.
 *
 * The SOAP `executeAnonymous` response carries `compiled` and `success` as the
 * strings `"true"` and `"false"`; `apex-node` converts them, but this server
 * does not assume which layer it is talking to. `undefined` means "the org did
 * not say", which every caller here treats as its own case rather than as false.
 */
function readBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function clamp(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** For an error message: what we got, when what we got is not what we wanted. */
export function describeShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of ${value.length}`;
  return `a value of type ${typeof value}`;
}

/**
 * The optional half of an outcome, with `undefined` explicitly permitted.
 *
 * `exactOptionalPropertyTypes` is on, which normally means "absent" and
 * "present and undefined" are different types. Here the callers genuinely have
 * `string | undefined` values in hand and want the undefined ones to *become*
 * absent, so the parameter admits undefined and {@link withOptional} does the
 * dropping.
 */
type OptionalOutcome = {
  [K in keyof Omit<AnonymousApexOutcome, 'compiled' | 'succeeded'>]?:
    | AnonymousApexOutcome[K]
    | undefined;
};

/**
 * Assembles an outcome, dropping absent optional fields entirely.
 *
 * An absent key rather than an explicit `undefined` is what we want: a
 * serialized `"line": null` in a result that compiled cleanly would read as
 * information, and there is none there.
 */
function withOptional(
  base: { compiled: boolean; succeeded: boolean },
  optional: OptionalOutcome,
): AnonymousApexOutcome {
  const outcome: AnonymousApexOutcome = { ...base };
  for (const [key, value] of Object.entries(optional)) {
    if (value === undefined) continue;
    // One assignment through a widened view. The keys come from
    // `AnonymousApexOutcome`'s own optional members, so the only thing being
    // suppressed is TypeScript's inability to correlate a key with its value
    // type across an `Object.entries` iteration.
    (outcome as unknown as Record<string, unknown>)[key] = value;
  }
  return outcome;
}
