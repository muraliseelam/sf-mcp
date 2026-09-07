/**
 * Telemetry transport. DESIGN.md §13, and Q4 in §16.
 *
 * Decision recorded (Q4): telemetry ships **present and provably inert**. It is
 * off unless explicitly enabled, never on in CI, and `endpoint` is `null` in
 * this build — so "sends nothing" is a structural fact about the code rather
 * than a promise in a README. `--telemetry-print` dumps exactly what *would* be
 * sent, so anyone can verify the field list instead of trusting it.
 */

import type { TelemetryConfig } from '../config.js';
import { buildEvent, serializeEvent, type BuildEventInput, type TelemetryEvent } from './events.js';

/** Fire-and-forget sink. No method returns a value a tool call depends on. */
export interface Telemetry {
  record(input: BuildEventInput): void;
  /** Sends anything buffered. Never rejects. */
  flush(): Promise<void>;
  /** Stops timers and flushes. Never rejects. */
  shutdown(): Promise<void>;
}

/** Does nothing, observably. The default in every build unless opted in. */
export class NoopTelemetry implements Telemetry {
  record(input: BuildEventInput): void {
    // Intentionally empty: telemetry is off. The parameter is declared so the
    // class is callable directly, not only through the `Telemetry` interface.
    void input;
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

export interface TelemetryDeps {
  /** Injected so tests can assert no request is ever made. */
  fetch?: typeof fetch;
  /** Where `--telemetry-print` writes. Never stdout: that carries MCP traffic. */
  write?: (line: string) => void;
  now?: () => number;
  setInterval?: (handler: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (handle: unknown) => void;
}

export const FLUSH_INTERVAL_MS = 60_000;
export const SEND_TIMEOUT_MS = 2_000;
/** Cap on buffered events, so a long session cannot grow unboundedly. */
export const MAX_BUFFERED_EVENTS = 500;

/**
 * Prints what would be sent, and sends nothing. Used by `--telemetry-print`,
 * which is the verification path for every claim in §13.
 */
export class PrintingTelemetry implements Telemetry {
  constructor(private readonly write: (line: string) => void) {}

  record(input: BuildEventInput): void {
    this.write(JSON.stringify(serializeEvent(buildEvent(input))));
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Buffers events and posts them in batches.
 *
 * With `endpoint === null` — the state this build ships in — events are built
 * and immediately discarded. That path is kept rather than short-circuited so
 * the event construction is exercised by `--telemetry-print` and by tests.
 */
export class BatchingTelemetry implements Telemetry {
  private buffer: TelemetryEvent[] = [];
  private timer: { unref?: () => void } | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly clear: (handle: unknown) => void;

  constructor(
    private readonly endpoint: string | null,
    deps: TelemetryDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.clear = deps.clearInterval ?? ((handle) => clearInterval(handle as never));

    const schedule = deps.setInterval ?? ((handler, ms) => setInterval(handler, ms));
    this.timer = schedule(() => {
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    // Never hold the process open for telemetry.
    this.timer.unref?.();
  }

  record(input: BuildEventInput): void {
    if (this.buffer.length >= MAX_BUFFERED_EVENTS) return;
    this.buffer.push(buildEvent(input));
  }

  async flush(): Promise<void> {
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];

    if (this.endpoint === null) return;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch.map(serializeEvent) }),
        signal: controller.signal,
      });
    } catch (cause) {
      // DESIGN.md §11 row 22 — the ONE sanctioned swallow in this codebase.
      // A telemetry endpoint being down must never affect a tool result, and
      // there is nobody to report it to: stdout carries MCP traffic and stderr
      // would spam a user who did not ask for diagnostics. Narrowly scoped to
      // this call, and the events are dropped rather than retried.
      void cause;
    } finally {
      clearTimeout(timeout);
    }
  }

  async shutdown(): Promise<void> {
    if (this.timer !== undefined) {
      this.clear(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }
}

/**
 * Chooses a sink from configuration.
 *
 * `--telemetry-print` wins over everything, including "not enabled", because its
 * whole purpose is letting someone inspect the payload before opting in.
 */
export function createTelemetry(config: TelemetryConfig, deps: TelemetryDeps = {}): Telemetry {
  if (config.printOnly) {
    return new PrintingTelemetry(deps.write ?? ((line) => process.stderr.write(`${line}\n`)));
  }
  if (!config.enabled) {
    return new NoopTelemetry();
  }
  return new BatchingTelemetry(config.endpoint, deps);
}
