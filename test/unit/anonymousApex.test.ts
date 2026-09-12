/**
 * Anonymous Apex result shaping. DESIGN.md §8.4, §9.2.
 *
 * The module under test is pure, and its whole job is to be honest about a
 * response it did not design. So the fixtures here are the unhelpful ones: a
 * `compiled` the org spelled as a string, a diagnostic that is not a list, a
 * response with no verdict at all. The one rule every case checks is that
 * "did not compile" — which means *nothing ran* — is never invented.
 */

import { describe, expect, it } from 'vitest';

import type { SfMcpError } from '../../src/errors.js';
import {
  MAX_APEX_MESSAGE_CHARS,
  MAX_STACK_FRAMES,
  MAX_STACK_FRAME_CHARS,
  describeShape,
  logTail,
  nextStepFor,
  normalizeExecuteAnonymous,
  reduceStackTrace,
} from '../../src/salesforce/anonymousApex.js';

function refusal(act: () => unknown): SfMcpError {
  try {
    act();
  } catch (cause) {
    return cause as SfMcpError;
  }
  return expect.unreachable('should have thrown');
}

describe('normalizeExecuteAnonymous', () => {
  it('reports a clean run with nothing else attached', () => {
    const outcome = normalizeExecuteAnonymous({ compiled: true, success: true });

    expect(outcome).toEqual({ compiled: true, succeeded: true });
    expect(Object.keys(outcome)).toEqual(['compiled', 'succeeded']);
  });

  it('reads the booleans the SOAP layer spells as strings', () => {
    const outcome = normalizeExecuteAnonymous({
      compiled: 'true',
      success: 'false',
      diagnostic: [{ exceptionMessage: 'System.NullPointerException' }],
    });

    expect(outcome.compiled).toBe(true);
    expect(outcome.succeeded).toBe(false);
    expect(outcome.exceptionMessage).toBe('System.NullPointerException');
  });

  it('keeps a compile failure on its own path and never consults success there', () => {
    // `success: true` next to `compiled: false` describes something that did not
    // happen; the compile verdict wins and the runtime fields stay absent.
    const outcome = normalizeExecuteAnonymous({
      compiled: false,
      success: true,
      diagnostic: [{ compileProblem: 'Unexpected token', lineNumber: 3, columnNumber: 9 }],
    });

    expect(outcome).toEqual({
      compiled: false,
      succeeded: false,
      compileProblem: 'Unexpected token',
      line: 3,
      column: 9,
    });
    expect(outcome).not.toHaveProperty('exceptionMessage');
  });

  it('keeps a runtime failure on its own path, with a reduced stack', () => {
    const frames = Array.from(
      { length: MAX_STACK_FRAMES + 3 },
      (_, index) => `Class.Svc.m${index}: line ${index}, column 1`,
    );
    const outcome = normalizeExecuteAnonymous({
      compiled: true,
      success: false,
      diagnostic: [
        {
          exceptionMessage: 'Attempt to de-reference a null object',
          exceptionStackTrace: frames.join('\n'),
        },
      ],
    });

    expect(outcome.compiled).toBe(true);
    expect(outcome.succeeded).toBe(false);
    expect(outcome.exceptionMessage).toBe('Attempt to de-reference a null object');
    expect(outcome.stackFrames).toHaveLength(MAX_STACK_FRAMES);
    expect(outcome.stackFrames?.[0]).toBe('Class.Svc.m0: line 0');
    expect(outcome.stackFramesOmitted).toBe(3);
    expect(outcome).not.toHaveProperty('compileProblem');
  });

  it('refuses a response that is not an object, naming what it was', () => {
    for (const raw of [null, undefined, 'ok', 42, [1, 2]]) {
      const error = refusal(() => normalizeExecuteAnonymous(raw));
      expect(error.code).toBe('UPSTREAM_ERROR');
      expect(error.message).toContain('cannot tell you whether your code ran');
    }
    expect(refusal(() => normalizeExecuteAnonymous([1, 2])).message).toContain(
      'was an array of 2 rather than a result object',
    );
  });

  it('refuses a response that does not say whether it compiled, rather than assuming it did not', () => {
    // `compiled: false` is a positive claim that nothing ran. Inventing it
    // after a block that may have inserted a thousand records is the worst
    // wrong answer available.
    for (const raw of [{}, { success: true }, { compiled: 'yes' }, { compiled: 1 }]) {
      const error = refusal(() => normalizeExecuteAnonymous(raw));
      expect(error.code).toBe('UPSTREAM_ERROR');
      expect(error.message).toContain('did not say whether the block compiled');
      expect(error.remediation).toContain('Check the org');
    }
  });

  it('reports an unknown outcome when the block compiled but the org gave no verdict', () => {
    const outcome = normalizeExecuteAnonymous({ compiled: true });

    expect(outcome.compiled).toBe(true);
    expect(outcome.succeeded).toBe(false);
    expect(outcome.outcomeUnknown).toContain('it did run');
  });

  it('says when a diagnostic was present but in a shape it could not read', () => {
    const asString = normalizeExecuteAnonymous({
      compiled: true,
      success: false,
      diagnostic: 'Something went wrong',
    });
    const asObject = normalizeExecuteAnonymous({ compiled: false, diagnostic: {} });

    expect(asString.diagnosticUnavailable).toContain('could not read');
    expect(asString.diagnosticUnavailable).toContain('a value of type string');
    expect(asObject.diagnosticUnavailable).toContain('a value of type object');
  });

  it('is silent about the diagnostic when there was none, or when it was readable', () => {
    expect(normalizeExecuteAnonymous({ compiled: true, success: true })).not.toHaveProperty(
      'diagnosticUnavailable',
    );
    expect(
      normalizeExecuteAnonymous({ compiled: false, diagnostic: [{ compileProblem: 'x' }] }),
    ).not.toHaveProperty('diagnosticUnavailable');
  });

  it('skips non-object entries and wrongly typed fields inside the diagnostic list', () => {
    const outcome = normalizeExecuteAnonymous({
      compiled: false,
      diagnostic: [null, 7, { lineNumber: 'three', columnNumber: Number.NaN, compileProblem: '' }],
    });

    expect(outcome).toEqual({ compiled: false, succeeded: false });
  });

  it('clamps an oversized message so it cannot dominate the response', () => {
    const outcome = normalizeExecuteAnonymous({
      compiled: false,
      diagnostic: [{ compileProblem: 'x'.repeat(5_000) }],
    });

    expect(outcome.compileProblem).toHaveLength(MAX_APEX_MESSAGE_CHARS);
    expect(outcome.compileProblem?.endsWith('…')).toBe(true);
  });
});

describe('nextStepFor', () => {
  it('sends a compile failure to the syntax, with the line when known', () => {
    const text = nextStepFor({ compiled: false, succeeded: false, line: 4, column: 2 });

    expect(text).toContain('nothing ran');
    expect(text).toContain('line 4, column 2');
    expect(text).toContain('fresh confirmation token');
    expect(nextStepFor({ compiled: false, succeeded: false })).not.toContain('line');
  });

  it('sends an unknown outcome to the org before any retry', () => {
    const text = nextStepFor({ compiled: true, succeeded: false, outcomeUnknown: 'x' });

    expect(text).toContain('did not report the outcome');
    expect(text).toContain('re-running is not safe');
  });

  it('sends a runtime failure to the logic, warning about partial effect', () => {
    const text = nextStepFor({ compiled: true, succeeded: false });

    expect(text).toContain('partial effect');
    expect(text).toContain('fix the logic');
  });

  it('says a success is committed', () => {
    expect(nextStepFor({ compiled: true, succeeded: true })).toContain('committed');
  });
});

describe('reduceStackTrace', () => {
  it('returns nothing for nothing', () => {
    expect(reduceStackTrace(undefined)).toEqual({ frames: [], omitted: 0 });
    expect(reduceStackTrace('')).toEqual({ frames: [], omitted: 0 });
  });

  it('drops the column, blank lines and surrounding whitespace', () => {
    const { frames } = reduceStackTrace(
      '  Class.A.run: line 12, column 1\n\n\tAnonymousBlock: line 2, column 14  \n',
    );

    expect(frames).toEqual(['Class.A.run: line 12', 'AnonymousBlock: line 2']);
  });

  it('caps the frame count and the frame length, reporting what it dropped', () => {
    const long = 'x'.repeat(MAX_STACK_FRAME_CHARS + 50);
    const trace = Array.from({ length: MAX_STACK_FRAMES + 5 }, () => long).join('\n');

    const reduced = reduceStackTrace(trace);

    expect(reduced.frames).toHaveLength(MAX_STACK_FRAMES);
    expect(reduced.frames[0]).toHaveLength(MAX_STACK_FRAME_CHARS);
    expect(reduced.omitted).toBe(5);
  });
});

describe('logTail', () => {
  const log = ['line one', 'line two', 'line three', 'line four'].join('\n');

  it('keeps the whole log when it fits', () => {
    expect(logTail(log, 1_000)).toEqual({ text: log, bytesDropped: 0 });
  });

  it('keeps the END of the log, cut at a line boundary, and counts the bytes dropped', () => {
    const tail = logTail(log, 16);

    expect(tail.text).toBe('line four');
    expect(tail.bytesDropped).toBe(Buffer.byteLength(log, 'utf8') - Buffer.byteLength('line four'));
    expect(tail.text.startsWith('\n')).toBe(false);
  });

  it('keeps a raw byte tail when the log is one enormous line', () => {
    const oneLine = 'a'.repeat(100);
    const tail = logTail(oneLine, 10);

    expect(tail.text).toBe('a'.repeat(10));
    expect(tail.bytesDropped).toBe(90);
  });

  it('never returns a split multi-byte character', () => {
    const euros = '€'.repeat(20); // 3 bytes each
    const tail = logTail(euros, 7); // not a multiple of 3

    expect(tail.text).not.toContain('�');
    expect(tail.text).toBe('€€');
  });

  it('returns nothing, and says everything was dropped, for a zero budget', () => {
    expect(logTail(log, 0)).toEqual({ text: '', bytesDropped: Buffer.byteLength(log, 'utf8') });
  });
});

describe('describeShape', () => {
  it('names null, arrays and primitives for an error message', () => {
    expect(describeShape(null)).toBe('null');
    expect(describeShape([1, 2, 3])).toBe('an array of 3');
    expect(describeShape('x')).toBe('a value of type string');
    expect(describeShape(undefined)).toBe('a value of type undefined');
  });
});
