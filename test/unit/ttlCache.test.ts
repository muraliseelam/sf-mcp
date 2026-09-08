/**
 * The in-memory cache every tool shares. DESIGN.md §2, §10.
 *
 * Three properties matter and none of them is visible from the tools that use
 * it: entries expire on a clock that is injected (so no test sleeps), the cache
 * is bounded (so a long session against a large org does not become the leak),
 * and a rejected load is **not** cached (so a transient failure does not poison
 * the next sixty seconds of every other tool's `meta`).
 */

import { describe, expect, it } from 'vitest';

import { DEFAULT_MAX_CACHE_ENTRIES, TtlCache } from '../../src/util/ttlCache.js';

function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('TtlCache', () => {
  it('refuses a non-positive TTL rather than caching forever', () => {
    expect(() => new TtlCache({ ttlMs: 0 })).toThrow(RangeError);
    expect(() => new TtlCache({ ttlMs: Number.NaN })).toThrow(RangeError);
  });

  it('returns a stored value inside the TTL and nothing after it', () => {
    const time = clock();
    const cache = new TtlCache<string>({ ttlMs: 1_000, now: time.now });

    cache.set('k', 'v');
    time.advance(999);
    expect(cache.get('k')).toBe('v');

    time.advance(2);
    expect(cache.get('k')).toBeUndefined();
  });

  it('drops the expired entry rather than keeping it around', () => {
    const time = clock();
    const cache = new TtlCache<string>({ ttlMs: 1_000, now: time.now });

    cache.set('k', 'v');
    time.advance(2_000);
    cache.get('k');

    expect(cache.size).toBe(0);
  });

  it('returns undefined for a key it never had', () => {
    expect(new TtlCache<string>({ ttlMs: 1_000 }).get('missing')).toBeUndefined();
  });

  it('evicts the oldest write once the entry cap is reached', () => {
    const cache = new TtlCache<number>({ ttlMs: 60_000, maxEntries: 2 });

    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
    expect(cache.size).toBe(2);
  });

  it('treats a rewrite as a fresh write for eviction order', () => {
    const cache = new TtlCache<number>({ ttlMs: 60_000, maxEntries: 2 });

    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('a', 11);
    cache.set('c', 3);

    // `a` was rewritten last, so `b` is the oldest write and goes first.
    expect(cache.get('a')).toBe(11);
    expect(cache.get('b')).toBeUndefined();
  });

  it('has a documented default cap', () => {
    expect(DEFAULT_MAX_CACHE_ENTRIES).toBe(256);
  });

  it('clears everything on demand', () => {
    const cache = new TtlCache<number>({ ttlMs: 60_000 });
    cache.set('a', 1);
    cache.clear();

    expect(cache.size).toBe(0);
  });
});

describe('TtlCache.getOrLoad', () => {
  it('computes once and serves the cached value afterwards', async () => {
    const cache = new TtlCache<number>({ ttlMs: 60_000 });
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(42);
    };

    expect(await cache.getOrLoad('k', load)).toBe(42);
    expect(await cache.getOrLoad('k', load)).toBe(42);
    expect(loads).toBe(1);
  });

  it('recomputes once the TTL has passed', async () => {
    const time = clock();
    const cache = new TtlCache<number>({ ttlMs: 1_000, now: time.now });
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(loads);
    };

    await cache.getOrLoad('k', load);
    time.advance(2_000);

    expect(await cache.getOrLoad('k', load)).toBe(2);
  });

  it('does NOT cache a rejection', async () => {
    // A cached failure would make a retry pointless for the whole TTL, and the
    // caller may well have fixed the cause.
    const cache = new TtlCache<number>({ ttlMs: 60_000 });
    let attempts = 0;

    await expect(
      cache.getOrLoad('k', () => {
        attempts += 1;
        return Promise.reject(new Error('INSUFFICIENT_ACCESS'));
      }),
    ).rejects.toThrow('INSUFFICIENT_ACCESS');

    await expect(cache.getOrLoad('k', () => Promise.resolve(7))).resolves.toBe(7);
    expect(attempts).toBe(1);
    expect(cache.size).toBe(1);
  });
});
