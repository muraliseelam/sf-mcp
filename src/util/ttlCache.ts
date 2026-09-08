/**
 * In-memory, per-instance TTL cache.
 *
 * All caches in this server are in-memory and die with the process (DESIGN.md
 * §2: "no caching org data to disk"). The instance is injected, never module
 * scope, so two servers in one process share nothing and a test gets a fresh
 * cache without resetting a global.
 */

export interface TtlCacheOptions {
  ttlMs: number;
  now?: () => number;
  /**
   * Cap on live entries. A long session against a large org must not grow
   * unboundedly, so the oldest entry is evicted rather than the cache being
   * allowed to become the leak.
   */
  maxEntries?: number;
}

export const DEFAULT_MAX_CACHE_ENTRIES = 256;

interface Entry<V> {
  value: V;
  expiresAt: number;
}

export class TtlCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: TtlCacheOptions) {
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new RangeError(`TtlCache needs a positive ttlMs; received ${String(options.ttlMs)}.`);
    }
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  /** The value if present and unexpired, otherwise `undefined`. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    // Delete first so a refreshed key moves to the end of the insertion order,
    // which is what makes the eviction below least-recently-*written*.
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  /**
   * Returns the cached value, or computes and stores it.
   *
   * A rejected `compute` is **not** cached: the caller may fix the cause and
   * retry, and a cached failure would make that retry pointless for the whole
   * TTL.
   */
  async getOrLoad(key: string, compute: () => Promise<V>): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const value = await compute();
    this.set(key, value);
    return value;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
