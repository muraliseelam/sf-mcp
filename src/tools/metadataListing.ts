/**
 * Shared `listMetadata` loading. DESIGN.md §7.5.
 *
 * Two tools need this — `list_metadata` and `diff_orgs` — and both are expected
 * to run against orgs with 10,000+ components, so the shape of it matters:
 *
 *  - **Batched three queries per call**, the Metadata API's per-call maximum.
 *  - **Bounded concurrency of four**, so a ten-type request is four round trips
 *    rather than ten, without opening an unbounded number of sockets.
 *  - **Memoised per (org, type) for five minutes**, on the injected cache rather
 *    than in module scope, so `diff_orgs` over the same types as a preceding
 *    `list_metadata` costs nothing.
 */

import type { ListMetadataQuery } from '../salesforce/orgProvider.js';
import {
  LIST_METADATA_BATCH_SIZE,
  batchTypes,
  toComponentSummaries,
  type ComponentSummary,
} from '../salesforce/metadata.js';
import type { OrgSession, ToolContext } from './runtime.js';

/** Simultaneous `listMetadata` calls. Four is 12 types in flight (§7.5). */
export const LIST_METADATA_CONCURRENCY = 4;

export interface ListingLoad {
  byType: ReadonlyMap<string, readonly ComponentSummary[]>;
  apiCalls: number;
}

/**
 * Loads every requested type, from cache where possible.
 *
 * A type the org returns nothing for is cached as an empty list, not left
 * uncached: "this org has no Flows" is an answer, and re-asking for it every
 * call would make the empty case the most expensive one.
 */
export async function loadListings(
  ctx: ToolContext,
  org: OrgSession,
  types: readonly string[],
): Promise<ListingLoad> {
  const byType = new Map<string, readonly ComponentSummary[]>();
  const missing: string[] = [];

  for (const type of dedupe(types)) {
    const cached = ctx.caches.metadataListings.get(cacheKey(org.summary.alias, type));
    if (cached === undefined) {
      missing.push(type);
    } else {
      byType.set(type, cached as readonly ComponentSummary[]);
    }
  }

  const batches = batchTypes(missing);
  let apiCalls = 0;

  await runWithConcurrency(batches, LIST_METADATA_CONCURRENCY, async (batch) => {
    const queries: ListMetadataQuery[] = batch.map((type) => ({ type }));
    const rows = await org.connection.listMetadata(queries);
    apiCalls += 1;

    const summaries = toComponentSummaries(rows);
    // Split the mixed response back out by type, seeding every requested type so
    // that one which returned nothing still gets an entry.
    const grouped = new Map<string, ComponentSummary[]>(batch.map((type) => [type, []]));
    for (const summary of summaries) {
      const bucket = grouped.get(summary.type);
      // A response row for a type we did not ask about is dropped rather than
      // added: it would not be complete, and a partial listing presented as a
      // listing is the misleading kind of truncation.
      if (bucket !== undefined) bucket.push(summary);
    }

    for (const [type, components] of grouped) {
      ctx.caches.metadataListings.set(cacheKey(org.summary.alias, type), components);
      byType.set(type, components);
    }
  });

  return { byType, apiCalls };
}

/** Flattens a load into one ordered list, types in the caller's order. */
export function flattenListings(
  load: ListingLoad,
  types: readonly string[],
): readonly ComponentSummary[] {
  const flat: ComponentSummary[] = [];
  for (const type of dedupe(types)) {
    flat.push(...(load.byType.get(type) ?? []));
  }
  return flat;
}

export function cacheKey(alias: string, type: string): string {
  // NUL cannot appear in an alias or a metadata type name, so it cannot be used
  // to make two different pairs collide on one key.
  return `${alias}\u0000${type}`;
}

function dedupe(types: readonly string[]): readonly string[] {
  return [...new Set(types)];
}

/**
 * Runs tasks with a fixed number in flight.
 *
 * Written out rather than pulled in as a dependency: it is nine lines, and a
 * concurrency limiter is not worth a package in a runtime tree this small.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await run(items[index]!);
    }
  });

  await Promise.all(workers);
}

export { LIST_METADATA_BATCH_SIZE };
