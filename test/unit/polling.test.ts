/**
 * Backoff, bounded polling and rate-limit retry. DESIGN.md §9.2, rows 13–14.
 *
 * **Not one of these tests waits on a real timer.** The clock and the sleep are
 * injected, so a two-minute backoff curve runs in microseconds *and* the exact
 * delay sequence is asserted rather than assumed. A test that really slept would
 * be slow and would still not prove the delays were the intended ones.
 *
 * The two exceptions are the two tests for `realSleep` itself, which resolve
 * immediately by construction — a zero delay and an already-aborted signal.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  MAX_POLL_ATTEMPTS,
  MAX_RATE_LIMIT_RETRIES,
  MAX_WAIT_SECONDS,
  POLL_MAX_DELAY_MS,
  RATE_LIMIT_CODE,
  clampWaitSeconds,
  isRateLimited,
  pollDelayMs,
  pollUntilDone,
  realClock,
  realSleep,
  withRateLimitRetry,
  type PollClock,
} from '../../src/salesforce/polling.js';
import { virtualClock } from '../fixtures/harness.js';

/** The shape jsforce throws for a rate limit: an Error carrying `errorCode`. */
function rateLimitError(): Error {
  return Object.assign(new Error('TotalRequests Limit exceeded.'), {
    errorCode: RATE_LIMIT_CODE,
  });
}

function clockOf(): PollClock & { delays: number[]; now: () => number } {
  const clock = virtualClock(0);
  return { now: clock.now, sleep: clock.sleep, delays: clock.delays };
}

describe('backoff curve', () => {
  it('doubles from one second and stops at the thirty-second cap', () => {
    const curve = [0, 1, 2, 3, 4, 5, 6, 7].map(pollDelayMs);

    expect(curve).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('never exceeds the cap, however many attempts have passed', () => {
    // Guards the `**` overflowing into Infinity rather than saturating.
    expect(pollDelayMs(200)).toBe(POLL_MAX_DELAY_MS);
  });

  it('spends a handful of calls on the full wait ceiling, not one per second', () => {
    // The reason for the curve: waiting the full 120 seconds costs 8 API calls,
    // not 120 out of the same daily budget the operation itself needs.
    let elapsed = 0;
    let polls = 0;
    while (elapsed < MAX_WAIT_SECONDS * 1_000) {
      elapsed += pollDelayMs(polls);
      polls += 1;
    }

    expect(polls).toBe(8);
  });
});

describe('clampWaitSeconds', () => {
  it('treats absent, zero and negative as "do not wait"', () => {
    expect(clampWaitSeconds(undefined)).toBe(0);
    expect(clampWaitSeconds(0)).toBe(0);
    expect(clampWaitSeconds(-5)).toBe(0);
  });

  it('clamps rather than refuses an over-large wait', () => {
    expect(clampWaitSeconds(10_000)).toBe(MAX_WAIT_SECONDS);
    expect(clampWaitSeconds(30)).toBe(30);
  });

  it('rejects a non-finite wait instead of turning it into an infinite deadline', () => {
    // Both fall back to "do not wait", which is the conservative reading: a
    // caller who sent NaN did not mean "poll for two minutes", and a deadline
    // computed from Infinity would never arrive.
    expect(clampWaitSeconds(Number.NaN)).toBe(0);
    expect(clampWaitSeconds(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('pollUntilDone', () => {
  it('sleeps once before the first check, then returns as soon as it is done', async () => {
    const clock = clockOf();
    const outcome = await pollUntilDone<string>({
      clock,
      deadlineAt: 120_000,
      check: () => Promise.resolve('Succeeded'),
      isDone: (value) => value === 'Succeeded',
    });

    expect(outcome).toMatchObject({ done: true, attempts: 1, stoppedBecause: 'done' });
    // One second, not zero: an operation enqueued a millisecond ago is never
    // finished, so an immediate check is an API call spent on "InProgress".
    expect(clock.delays).toEqual([1_000]);
  });

  it('walks the documented curve while the operation is still running', async () => {
    const clock = clockOf();
    const statuses = ['InProgress', 'InProgress', 'InProgress', 'Succeeded'];
    let index = 0;

    const outcome = await pollUntilDone<string>({
      clock,
      deadlineAt: 120_000,
      check: () => Promise.resolve(statuses[index++] ?? 'Succeeded'),
      isDone: (value) => value === 'Succeeded',
    });

    expect(outcome.attempts).toBe(4);
    expect(clock.delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(outcome.waitedMs).toBe(15_000);
  });

  it('row 14: gives up at the deadline and reports the last status, not an error', async () => {
    const clock = clockOf();

    const outcome = await pollUntilDone<string>({
      clock,
      deadlineAt: 10_000,
      check: () => Promise.resolve('InProgress'),
      isDone: () => false,
    });

    expect(outcome.stoppedBecause).toBe('deadline');
    expect(outcome.done).toBe(false);
    // A real status, not "unknown": an outcome with nothing to show would force
    // the caller to make the very call this function exists to make.
    expect(outcome.value).toBe('InProgress');
  });

  it('never sleeps past the deadline', async () => {
    const clock = clockOf();

    await pollUntilDone<string>({
      // Three seconds, against a curve whose second step is two seconds and
      // whose third is four: the last sleep must be clipped to one.
      clock,
      deadlineAt: 3_000,
      check: () => Promise.resolve('InProgress'),
      isDone: () => false,
    });

    expect(clock.delays).toEqual([1_000, 2_000]);
    expect(clock.now()).toBe(3_000);
  });

  it('always checks at least once, even with a deadline already in the past', async () => {
    const clock = clockOf();
    const check = vi.fn(() => Promise.resolve('Queued'));

    const outcome = await pollUntilDone<string>({
      clock,
      deadlineAt: -1,
      check,
      isDone: () => false,
    });

    expect(check).toHaveBeenCalledTimes(1);
    expect(clock.delays).toEqual([]);
    expect(outcome.stoppedBecause).toBe('deadline');
  });

  it('stops after the attempt ceiling even when the clock never moves', async () => {
    // A sleep that does not sleep turns the deadline into no bound at all and
    // the loop into a spin against the org. Found by an integration fixture
    // whose sleep resolved immediately; the guard belongs here, not in callers.
    const frozen: PollClock = { now: () => 0, sleep: () => Promise.resolve() };
    const check = vi.fn(() => Promise.resolve('InProgress'));

    const outcome = await pollUntilDone<string>({
      clock: frozen,
      deadlineAt: Number.MAX_SAFE_INTEGER,
      check,
      isDone: () => false,
    });

    expect(outcome.attempts).toBe(MAX_POLL_ATTEMPTS);
    expect(outcome.stoppedBecause).toBe('deadline');
    expect(check).toHaveBeenCalledTimes(MAX_POLL_ATTEMPTS);
  });

  it('never reaches the attempt ceiling on a real curve inside the wait ceiling', () => {
    // The deadline is the real bound; the attempt ceiling is slack above it.
    let elapsed = 0;
    let polls = 0;
    while (elapsed < MAX_WAIT_SECONDS * 1_000) {
      elapsed += pollDelayMs(polls);
      polls += 1;
    }

    expect(polls).toBeLessThan(MAX_POLL_ATTEMPTS);
  });

  it('stops when the client cancels, and says that is why', async () => {
    const clock = clockOf();
    const controller = new AbortController();

    const outcome = await pollUntilDone<string>({
      clock,
      deadlineAt: 120_000,
      signal: controller.signal,
      check: () => {
        controller.abort();
        return Promise.resolve('InProgress');
      },
      isDone: () => false,
    });

    expect(outcome.stoppedBecause).toBe('cancelled');
    expect(outcome.attempts).toBe(1);
  });

  it('reports progress only while it is still running', async () => {
    const clock = clockOf();
    const seen: number[] = [];
    const statuses = ['InProgress', 'InProgress', 'Succeeded'];
    let index = 0;

    await pollUntilDone<string>({
      clock,
      deadlineAt: 120_000,
      check: () => Promise.resolve(statuses[index++] ?? 'Succeeded'),
      isDone: (value) => value === 'Succeeded',
      onProgress: (_value, attempt) => seen.push(attempt),
    });

    // Two reports, not three: the check that finished the operation is reported
    // by the result, not by a progress notification.
    expect(seen).toEqual([1, 2]);
  });

  it('propagates a failed status read rather than swallowing it into a timeout', async () => {
    const clock = clockOf();

    await expect(
      pollUntilDone<string>({
        clock,
        deadlineAt: 120_000,
        check: () => Promise.reject(new Error('INVALID_SESSION_ID')),
        isDone: () => true,
      }),
    ).rejects.toThrow('INVALID_SESSION_ID');
  });
});

describe('isRateLimited', () => {
  it('recognises the three shapes the Salesforce libraries produce', () => {
    expect(isRateLimited({ errorCode: RATE_LIMIT_CODE })).toBe(true);
    expect(isRateLimited(Object.assign(new Error('nope'), { name: RATE_LIMIT_CODE }))).toBe(true);
    expect(isRateLimited(new Error(`${RATE_LIMIT_CODE}: TotalRequests Limit exceeded.`))).toBe(
      true,
    );
  });

  it('does not treat an unrelated failure as a rate limit', () => {
    // The predicate has to be narrow: retrying a deploy enqueue that actually
    // succeeded would start a second deploy.
    expect(isRateLimited(new Error('FIELD_INTEGRITY_EXCEPTION'))).toBe(false);
    expect(isRateLimited({ errorCode: 'INVALID_SESSION_ID' })).toBe(false);
    expect(isRateLimited(null)).toBe(false);
    expect(isRateLimited(undefined)).toBe(false);
    expect(isRateLimited(42)).toBe(false);
  });

  it('recognises a bare string, which the SOAP path sometimes throws', () => {
    expect(isRateLimited(`something ${RATE_LIMIT_CODE} something`)).toBe(true);
    expect(isRateLimited('an ordinary failure')).toBe(false);
  });
});

describe('withRateLimitRetry (row 13)', () => {
  it('returns the first success without sleeping', async () => {
    const clock = clockOf();

    await expect(
      withRateLimitRetry({ clock, operation: () => Promise.resolve('ok') }),
    ).resolves.toBe('ok');
    expect(clock.delays).toEqual([]);
  });

  it('retries a rate limit on the documented curve and then succeeds', async () => {
    const clock = clockOf();
    let attempt = 0;

    const result = await withRateLimitRetry({
      clock,
      operation: () => {
        attempt += 1;
        if (attempt <= 2) return Promise.reject(rateLimitError());
        return Promise.resolve('ok');
      },
    });

    expect(result).toBe('ok');
    expect(clock.delays).toEqual([1_000, 2_000]);
  });

  it('gives up after four retries and rethrows the org’s own error untouched', async () => {
    const clock = clockOf();
    const cause = Object.assign(new Error('REQUEST_LIMIT_EXCEEDED'), {
      errorCode: RATE_LIMIT_CODE,
    });
    let attempts = 0;

    await expect(
      withRateLimitRetry({
        clock,
        operation: () => {
          attempts += 1;
          return Promise.reject(cause);
        },
      }),
    ).rejects.toBe(cause);

    // Five calls: the first attempt plus MAX_RATE_LIMIT_RETRIES retries.
    expect(attempts).toBe(MAX_RATE_LIMIT_RETRIES + 1);
    expect(clock.delays).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it('does not retry anything but a rate limit', async () => {
    const clock = clockOf();
    let attempts = 0;

    await expect(
      withRateLimitRetry({
        clock,
        operation: () => {
          attempts += 1;
          return Promise.reject(new Error('INVALID_SESSION_ID'));
        },
      }),
    ).rejects.toThrow('INVALID_SESSION_ID');

    expect(attempts).toBe(1);
    expect(clock.delays).toEqual([]);
  });

  it('announces each retry so a caller can report the wait', async () => {
    const clock = clockOf();
    const retries: { attempt: number; delayMs: number }[] = [];
    let attempt = 0;

    await withRateLimitRetry({
      clock,
      maxRetries: 2,
      onRetry: (a, delayMs) => retries.push({ attempt: a, delayMs }),
      operation: () => {
        attempt += 1;
        if (attempt === 1) return Promise.reject(rateLimitError());
        return Promise.resolve('ok');
      },
    });

    expect(retries).toEqual([{ attempt: 1, delayMs: 1_000 }]);
  });
});

describe('realSleep', () => {
  it('resolves immediately for a non-positive delay, scheduling no timer', async () => {
    await expect(realSleep(0)).resolves.toBeUndefined();
    await expect(realSleep(-1)).resolves.toBeUndefined();
  });

  it('resolves immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    // A minute of nominal delay that must not actually elapse; if the abort
    // check were missing, vitest's own timeout would fail this.
    await expect(realSleep(60_000, controller.signal)).resolves.toBeUndefined();
  });

  it('resolves early when the signal aborts mid-sleep', async () => {
    const controller = new AbortController();
    const pending = realSleep(60_000, controller.signal);
    controller.abort();

    await expect(pending).resolves.toBeUndefined();
  });

  it('is the clock the running server uses', () => {
    expect(realClock.sleep).toBe(realSleep);
    expect(realClock.now()).toBeGreaterThan(0);
  });
});
