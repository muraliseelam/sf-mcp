/**
 * Backoff, bounded polling and rate-limit retry. DESIGN.md §9.2, rows 13 and 14.
 *
 * Two long-running server-side operations arrive with milestone 6 —
 * `deploy_validate` and `run_apex_tests` — and both raise the same question:
 * what does the tool do while the org is still working?
 *
 * The answer this server gives is *not* "block until it finishes". A check-only
 * deploy on a large org runs for minutes and a full test run for tens of
 * minutes; holding an MCP request open that long either times the client out or
 * pins a connection for no benefit. So the default is to return the id
 * immediately, and `wait` is the opt-in that polls — with a hard ceiling, an
 * exponential curve, and a timeout that is a *result*, not an error (row 14).
 *
 * **Why exponential and not a fixed interval.** Polling a deploy every second
 * for two minutes is 120 API calls out of the same daily budget the deploy
 * itself needs, to learn nothing 119 times. The curve below spends 8 calls on
 * the same two minutes. The 30-second cap exists because past that the poll
 * stops feeling like progress to whoever is waiting.
 *
 * **Everything here takes its clock and its sleep as arguments.** Nothing in
 * this file reads `Date.now` or calls `setTimeout`, so a test can walk a
 * two-minute backoff curve in microseconds and assert the exact delay sequence.
 * A test that really slept would be both slow and untrustworthy.
 */

/** Clock and sleep, injected. See the module comment. */
export interface PollClock {
  now(): number;
  /** Resolves after `ms`, or early if `signal` aborts. Never rejects. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** First delay after the operation is enqueued. */
export const POLL_INITIAL_DELAY_MS = 1_000;
/** Ceiling on any single delay (§9.2: "1s → 30s cap"). */
export const POLL_MAX_DELAY_MS = 30_000;
/** Doubling. Reaches the cap on the sixth poll, which is ~61s in. */
export const POLL_BACKOFF_FACTOR = 2;

/**
 * Ceiling on `wait`, in seconds (§9.2: "a hard 120s ceiling").
 *
 * Larger values are clamped rather than refused, matching how `maxRows` treats
 * an over-large request: the caller asked for something reasonable in spirit,
 * and an error would only make them ask again.
 */
export const MAX_WAIT_SECONDS = 120;

/** Retries for a rate-limited call before it is surfaced (row 13). */
export const MAX_RATE_LIMIT_RETRIES = 4;

/**
 * Hard ceiling on checks in one poll, independent of the deadline.
 *
 * The deadline is the real bound, and eight checks cover the full 120-second
 * ceiling. This exists because the deadline is enforced by a clock and a sleep
 * that are *injected*: a sleep that returns immediately turns the loop into a
 * spin that hammers the org until wall-clock time catches up. That is not a
 * hypothetical — it is what a fixture with a no-op sleep did, and the fix
 * belongs here rather than in every caller.
 */
export const MAX_POLL_ATTEMPTS = 32;

/**
 * Delay before poll number `attempt`, zero-based.
 *
 * `1s, 2s, 4s, 8s, 16s, 30s, 30s, …` — the sixth value is the cap rather than
 * 32s, which is the whole point of having a cap.
 */
export function pollDelayMs(attempt: number): number {
  if (attempt <= 0) return POLL_INITIAL_DELAY_MS;
  const uncapped = POLL_INITIAL_DELAY_MS * POLL_BACKOFF_FACTOR ** attempt;
  return Math.min(uncapped, POLL_MAX_DELAY_MS);
}

/** Clamps a caller's `wait` to the range this server will actually honour. */
export function clampWaitSeconds(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return 0;
  return Math.min(Math.floor(requested), MAX_WAIT_SECONDS);
}

export type PollStop = 'done' | 'deadline' | 'cancelled';

export interface PollOutcome<T> {
  /** The last status observed. Always present: at least one check always runs. */
  value: T;
  done: boolean;
  /** `check()` calls made. */
  attempts: number;
  /** Time spent sleeping, by the injected clock. */
  waitedMs: number;
  stoppedBecause: PollStop;
}

export interface PollInput<T> {
  clock: PollClock;
  /** Absolute epoch-ms deadline. Never overrun; the last sleep is clamped to it. */
  deadlineAt: number;
  /** One status read. Whatever it throws propagates — polling never hides a failure. */
  check: () => Promise<T>;
  isDone: (value: T) => boolean;
  /** Called after each not-yet-done check, so a caller can report progress. */
  onProgress?: ((value: T, attempt: number) => void) | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Polls until done, until the deadline, or until cancelled — whichever is first.
 *
 * **Sleeps before the first check, deliberately.** An operation enqueued a
 * millisecond ago is never finished, so checking immediately spends an API call
 * to be told "InProgress". Callers that want no status call at all pass
 * `wait: 0` and never come here.
 *
 * At least one check always runs, so `value` is always a real status: an
 * outcome that said "timed out" with nothing to show would force the caller to
 * make the very call this function exists to make.
 */
export async function pollUntilDone<T>(input: PollInput<T>): Promise<PollOutcome<T>> {
  const { clock, deadlineAt, check, isDone } = input;
  let attempts = 0;
  let waitedMs = 0;

  for (;;) {
    const remaining = deadlineAt - clock.now();
    // Never sleep past the deadline: `wait: 30` must return in 30 seconds even
    // when the next step of the curve is 30 seconds long.
    const delay = Math.max(0, Math.min(pollDelayMs(attempts), remaining));
    if (delay > 0) {
      await clock.sleep(delay, input.signal);
      waitedMs += delay;
    }

    const value = await check();
    attempts += 1;

    if (isDone(value)) {
      return { value, done: true, attempts, waitedMs, stoppedBecause: 'done' };
    }
    if (input.signal?.aborted === true) {
      return { value, done: false, attempts, waitedMs, stoppedBecause: 'cancelled' };
    }
    if (clock.now() >= deadlineAt || attempts >= MAX_POLL_ATTEMPTS) {
      return { value, done: false, attempts, waitedMs, stoppedBecause: 'deadline' };
    }

    input.onProgress?.(value, attempts);
  }
}

export interface RateLimitRetryInput<T> {
  clock: PollClock;
  operation: () => Promise<T>;
  /** Called before each retry, so a caller can report the wait. */
  onRetry?: ((attempt: number, delayMs: number) => void) | undefined;
  signal?: AbortSignal | undefined;
  /** Overridable so a test can prove the retry count without a long curve. */
  maxRetries?: number | undefined;
}

/**
 * Retries a call the org rate-limited, and only that (row 13).
 *
 * Any other failure is rethrown on the first attempt. Retrying a
 * `FIELD_INTEGRITY_EXCEPTION` four times would turn a fixable error into a
 * slow fixable error, and retrying a deploy enqueue that actually succeeded
 * would start a second deploy — so the predicate is narrow on purpose.
 *
 * After the last retry the original cause is rethrown unchanged; the caller
 * decides how to describe it, because only the caller knows the remaining-limit
 * numbers row 13 asks for.
 */
export async function withRateLimitRetry<T>(input: RateLimitRetryInput<T>): Promise<T> {
  const maxRetries = input.maxRetries ?? MAX_RATE_LIMIT_RETRIES;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await input.operation();
    } catch (cause) {
      if (attempt >= maxRetries || !isRateLimited(cause)) throw cause;
      const delay = pollDelayMs(attempt);
      input.onRetry?.(attempt + 1, delay);
      await input.clock.sleep(delay, input.signal);
    }
  }
}

/** The org's own name for "you are asking too often". */
export const RATE_LIMIT_CODE = 'REQUEST_LIMIT_EXCEEDED';

/**
 * Whether a thrown value is the org saying it is rate-limited.
 *
 * Three shapes, because the Salesforce libraries produce all three: jsforce
 * sets `errorCode` on the error, `@salesforce/core` sometimes sets `name`, and
 * the SOAP Metadata API path surfaces it only inside the message text.
 */
export function isRateLimited(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) {
    return typeof cause === 'string' && cause.includes(RATE_LIMIT_CODE);
  }
  const record = cause as { errorCode?: unknown; name?: unknown; message?: unknown };
  if (record.errorCode === RATE_LIMIT_CODE || record.name === RATE_LIMIT_CODE) return true;
  return typeof record.message === 'string' && record.message.includes(RATE_LIMIT_CODE);
}

/**
 * The real sleep, for the running server.
 *
 * Resolves early on abort rather than rejecting: a cancelled request should
 * stop waiting, and turning cancellation into an exception would mean every
 * poll loop needed a catch that did nothing but ignore it.
 */
export function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The clock the running server uses. Tests build their own. */
export const realClock: PollClock = { now: () => Date.now(), sleep: realSleep };
