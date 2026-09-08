/**
 * HTTP session bookkeeping. DESIGN.md §6.
 *
 * "Sessions expire after 30 min idle" is the whole of the requirement, and the
 * reason it matters is not tidiness: each session holds an `McpServer`, its
 * transport, and — through the org provider — a live authenticated Salesforce
 * connection. A server left running for a week with no expiry accumulates one
 * of those per client restart.
 *
 * The clock is injected, so the expiry rule is a unit test rather than a
 * fourteen-hour one. Nothing here calls `Date.now` or `setInterval`; the sweep
 * is a method the caller decides when to run.
 */

/** Idle time after which a session is closed (§6). */
export const SESSION_IDLE_MS = 30 * 60 * 1000;

/** How often the HTTP server sweeps for idle sessions. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * A cap on concurrent sessions.
 *
 * The idle sweep is the real control; this is the backstop for the case the
 * sweep cannot help with — a client reconnecting in a loop faster than sessions
 * expire. The oldest is closed rather than the newest refused, so a genuine
 * reconnection always succeeds.
 */
export const MAX_SESSIONS = 64;

/** What a session owns, and how to shut it down. */
export interface SessionHandle {
  /** Closes the transport and its server. Must not throw. */
  close(): Promise<void>;
}

interface Entry<T extends SessionHandle> {
  handle: T;
  lastSeenAt: number;
}

export interface SessionRegistryOptions {
  now: () => number;
  idleMs?: number;
  maxSessions?: number;
  /**
   * Called when a session is closed by the registry rather than by its client,
   * so the caller can log why a client's next request will 404.
   */
  onEvicted?: (sessionId: string, reason: 'idle' | 'capacity' | 'shutdown') => void;
}

/**
 * Live HTTP sessions, keyed by session id.
 *
 * Per-instance, never module scope, like every other cache in this server: two
 * HTTP servers in one process share nothing.
 */
export class SessionRegistry<T extends SessionHandle> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly maxSessions: number;
  private readonly onEvicted: (sessionId: string, reason: 'idle' | 'capacity' | 'shutdown') => void;

  constructor(options: SessionRegistryOptions) {
    this.now = options.now;
    this.idleMs = options.idleMs ?? SESSION_IDLE_MS;
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS;
    this.onEvicted = options.onEvicted ?? (() => undefined);
  }

  get size(): number {
    return this.entries.size;
  }

  get ids(): readonly string[] {
    return [...this.entries.keys()];
  }

  /**
   * Registers a session, evicting the oldest if that would exceed the cap.
   *
   * @returns the ids evicted to make room, so the caller can await their close.
   */
  add(sessionId: string, handle: T): readonly string[] {
    this.entries.set(sessionId, { handle, lastSeenAt: this.now() });

    const evicted: string[] = [];
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
      evicted.push(oldest.value);
      this.onEvicted(oldest.value, 'capacity');
    }
    return evicted;
  }

  /**
   * The session, if it is live, marking it as used.
   *
   * `get` touching the entry is what makes "idle" mean idle rather than old: a
   * client polling every minute keeps its session indefinitely, which is
   * correct, and a client that went away loses it.
   */
  get(sessionId: string): T | undefined {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return undefined;
    entry.lastSeenAt = this.now();
    return entry.handle;
  }

  /** Whether a session exists, **without** marking it as used. */
  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  /** Forgets a session the client closed itself. Returns its handle, if any. */
  remove(sessionId: string): T | undefined {
    const entry = this.entries.get(sessionId);
    this.entries.delete(sessionId);
    return entry?.handle;
  }

  /** Every session idle for longer than the TTL, removed and returned. */
  takeIdle(): readonly { sessionId: string; handle: T }[] {
    const cutoff = this.now() - this.idleMs;
    const expired: { sessionId: string; handle: T }[] = [];

    for (const [sessionId, entry] of this.entries) {
      if (entry.lastSeenAt <= cutoff) {
        expired.push({ sessionId, handle: entry.handle });
        this.entries.delete(sessionId);
        this.onEvicted(sessionId, 'idle');
      }
    }
    return expired;
  }

  /** Every session, removed and returned, for shutdown. */
  takeAll(): readonly { sessionId: string; handle: T }[] {
    const all = [...this.entries].map(([sessionId, entry]) => ({
      sessionId,
      handle: entry.handle,
    }));
    for (const { sessionId } of all) this.onEvicted(sessionId, 'shutdown');
    this.entries.clear();
    return all;
  }
}

/**
 * Closes a batch of sessions without letting one failure strand the rest.
 *
 * A transport whose socket has already gone can throw on close, and during
 * shutdown that must not stop the other sessions from being closed. The causes
 * are collected and returned rather than swallowed, so the caller can log them.
 */
export async function closeAll<T extends SessionHandle>(
  sessions: readonly { sessionId: string; handle: T }[],
): Promise<readonly { sessionId: string; cause: unknown }[]> {
  const failures: { sessionId: string; cause: unknown }[] = [];

  await Promise.all(
    sessions.map(async ({ sessionId, handle }) => {
      try {
        await handle.close();
      } catch (cause) {
        failures.push({ sessionId, cause });
      }
    }),
  );
  return failures;
}
