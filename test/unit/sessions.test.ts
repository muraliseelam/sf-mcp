/**
 * HTTP session lifecycle. DESIGN.md §6 ("sessions expire after 30 min idle").
 *
 * The clock is injected, so the thirty-minute rule is asserted in microseconds.
 * It matters because each session holds an `McpServer`, a transport and — via
 * the org provider — a live authenticated Salesforce connection; a server left
 * running for a week without expiry accumulates one per client restart.
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_SESSIONS,
  SESSION_IDLE_MS,
  SessionRegistry,
  closeAll,
  type SessionHandle,
} from '../../src/transports/sessions.js';

interface FakeSession extends SessionHandle {
  id: string;
  closed: boolean;
}

function session(id: string, options: { failOnClose?: boolean } = {}): FakeSession {
  const handle: FakeSession = {
    id,
    closed: false,
    close: () => {
      if (options.failOnClose === true) return Promise.reject(new Error(`socket gone: ${id}`));
      handle.closed = true;
      return Promise.resolve();
    },
  };
  return handle;
}

function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('SessionRegistry', () => {
  it('stores and returns a session', () => {
    const registry = new SessionRegistry<FakeSession>({ now: () => 0 });
    const a = session('a');

    registry.add('a', a);

    expect(registry.get('a')).toBe(a);
    expect(registry.size).toBe(1);
    expect(registry.ids).toEqual(['a']);
  });

  it('returns nothing for a session it does not have', () => {
    expect(new SessionRegistry<FakeSession>({ now: () => 0 }).get('missing')).toBeUndefined();
  });

  it('expires a session idle for the documented thirty minutes', () => {
    const time = clock();
    const registry = new SessionRegistry<FakeSession>({ now: time.now });
    registry.add('a', session('a'));

    time.advance(SESSION_IDLE_MS - 1);
    expect(registry.takeIdle()).toEqual([]);

    time.advance(2);
    expect(registry.takeIdle().map((entry) => entry.sessionId)).toEqual(['a']);
    expect(registry.size).toBe(0);
  });

  it('keeps a session a client is still using, so "idle" means idle and not old', () => {
    const time = clock();
    const registry = new SessionRegistry<FakeSession>({ now: time.now });
    registry.add('a', session('a'));

    // A client polling every twenty minutes for two hours keeps its session.
    for (let poll = 0; poll < 6; poll += 1) {
      time.advance(20 * 60_000);
      expect(registry.get('a')).toBeDefined();
    }

    expect(registry.takeIdle()).toEqual([]);
    expect(registry.size).toBe(1);
  });

  it('does not touch the entry on `has`, so a probe cannot keep a dead session alive', () => {
    const time = clock();
    const registry = new SessionRegistry<FakeSession>({ now: time.now });
    registry.add('a', session('a'));

    time.advance(SESSION_IDLE_MS - 10);
    expect(registry.has('a')).toBe(true);
    time.advance(20);

    expect(registry.takeIdle().map((entry) => entry.sessionId)).toEqual(['a']);
  });

  it('expires several at once and leaves the live ones alone', () => {
    const time = clock();
    const registry = new SessionRegistry<FakeSession>({ now: time.now });
    registry.add('old-1', session('old-1'));
    registry.add('old-2', session('old-2'));

    time.advance(SESSION_IDLE_MS + 1);
    registry.add('fresh', session('fresh'));

    expect(
      registry
        .takeIdle()
        .map((entry) => entry.sessionId)
        .sort(),
    ).toEqual(['old-1', 'old-2']);
    expect(registry.ids).toEqual(['fresh']);
  });

  it('evicts the oldest rather than refusing the newest at the cap', () => {
    // A client reconnecting in a loop faster than sessions expire must still be
    // able to connect; it is the stale ones that should go.
    const registry = new SessionRegistry<FakeSession>({ now: () => 0, maxSessions: 2 });
    registry.add('a', session('a'));
    registry.add('b', session('b'));

    const evicted = registry.add('c', session('c'));

    expect(evicted).toEqual(['a']);
    expect(registry.ids).toEqual(['b', 'c']);
  });

  it('has a documented default cap', () => {
    expect(MAX_SESSIONS).toBe(64);
    expect(SESSION_IDLE_MS).toBe(30 * 60 * 1000);
  });

  it('says why a session went, so a client 404 has an explanation in the log', () => {
    const seen: { sessionId: string; reason: string }[] = [];
    const time = clock();
    const registry = new SessionRegistry<FakeSession>({
      now: time.now,
      maxSessions: 1,
      onEvicted: (sessionId, reason) => seen.push({ sessionId, reason }),
    });

    registry.add('a', session('a'));
    registry.add('b', session('b'));
    time.advance(SESSION_IDLE_MS + 1);
    registry.takeIdle();
    registry.add('c', session('c'));
    registry.takeAll();

    expect(seen).toEqual([
      { sessionId: 'a', reason: 'capacity' },
      { sessionId: 'b', reason: 'idle' },
      { sessionId: 'c', reason: 'shutdown' },
    ]);
  });

  it('removes a session the client closed itself and returns its handle', () => {
    const registry = new SessionRegistry<FakeSession>({ now: () => 0 });
    const a = session('a');
    registry.add('a', a);

    expect(registry.remove('a')).toBe(a);
    expect(registry.remove('a')).toBeUndefined();
    expect(registry.size).toBe(0);
  });

  it('takes everything for shutdown and empties itself', () => {
    const registry = new SessionRegistry<FakeSession>({ now: () => 0 });
    registry.add('a', session('a'));
    registry.add('b', session('b'));

    expect(registry.takeAll().map((entry) => entry.sessionId)).toEqual(['a', 'b']);
    expect(registry.size).toBe(0);
  });
});

describe('closeAll', () => {
  it('closes every session', async () => {
    const handles = [session('a'), session('b')];
    const failures = await closeAll(handles.map((handle) => ({ sessionId: handle.id, handle })));

    expect(failures).toEqual([]);
    expect(handles.every((handle) => handle.closed)).toBe(true);
  });

  it('does not let one failed close strand the rest', async () => {
    // A transport whose socket has already gone throws on close, and during
    // shutdown that must not stop the others from closing.
    const bad = session('bad', { failOnClose: true });
    const good = session('good');

    const failures = await closeAll([
      { sessionId: 'bad', handle: bad },
      { sessionId: 'good', handle: good },
    ]);

    expect(good.closed).toBe(true);
    expect(failures.map((failure) => failure.sessionId)).toEqual(['bad']);
    // Reported, not swallowed: the caller logs it.
    expect(String((failures[0]?.cause as Error).message)).toContain('socket gone');
  });

  it('is fine with nothing to close', async () => {
    expect(await closeAll([])).toEqual([]);
  });
});
