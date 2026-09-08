/**
 * `org_limits` — Tier 0. DESIGN.md §9.2, §10, failure row 12.
 *
 * This is the tool other tools depend on without calling. `/limits` is free —
 * it does not consume a daily API request — so this tool populates the cache
 * that every other tool reads `meta.limitsRemaining` from. Nothing else writes
 * that cache, which is why no tool has to spend a request guessing.
 */

import { z } from 'zod';

import { SafetyTier } from '../safety/tiers.js';
import {
  DAILY_API_REQUESTS,
  filterLimits,
  nearlyExhausted,
  toLimitSummaries,
  type LimitSummary,
} from '../salesforce/limits.js';
import type { ToolDefinition } from '../server/registry.js';
import { targetOrgSchema, truncationNote } from './common.js';
import { createWriter, defineTool, type ToolContext, pageOutcome } from './runtime.js';

const DESCRIPTION = [
  'Report an org\u2019s governor limits — API requests, storage, async jobs — and how much of each is consumed. For a live view without a tool call, read the org://limits resource instead; it is the same data and the cheaper path when you only want to look.',
  'Consumes no daily API requests: the /limits endpoint is exempt. Results are cached for 60 seconds and a repeat call inside that window makes no request at all.',
  `Returns one budget-bounded page sorted most-consumed first, so if it is truncated what survives is what is closest to breaking. ${DAILY_API_REQUESTS} is always included regardless of the sort.`,
  'Cheaper path when you want one number: pass `filter` with a substring such as "Api" or "Storage" rather than reading the whole list.',
  'nearlyExhausted names every limit at or above 95% consumed — relay those to the user, because a job that fails on limits fails without a useful error.',
  'Fails with ORG_NOT_FOUND when the alias is not an authenticated org; fix it by running `sf org login web` or passing an alias from `sf org list`.',
].join(' ');

const schema = {
  filter: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Case-insensitive substring of the limit name, for example "Api" or "Storage". Cheaper than reading every limit and then ignoring most of them.',
    ),
  targetOrg: targetOrgSchema,
};

export function orgLimitsTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'org_limits',
    tier: SafetyTier.Read,
    title: 'Report org governor limits',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      // `getOrLoad` does not cache rejections, so a transient failure here does
      // not poison the next 60 seconds of every other tool's `meta`.
      let apiCalls = 0;
      const raw = await ctx.caches.limits.getOrLoad(org.summary.alias, async () => {
        apiCalls += 1;
        return org.connection.limits();
      });

      const all = toLimitSummaries(raw);
      const selected = withDailyApiRequests(filterLimits(all, args.filter), all);

      const writer = createWriter<LimitSummary>(ctx, org.summary);
      const emitted: LimitSummary[] = [];
      for (const summary of selected) {
        if (!writer.tryPush(summary)) break;
        emitted.push(summary);
      }

      const withheld = selected.length - emitted.length;
      const data = {
        limits: emitted,
        limitCount: selected.length,
        nearlyExhausted: nearlyExhausted(all),
        // `apiCalls: 0` in meta is ambiguous — it could mean "free" or "cached".
        // Saying which removes the guess.
        fromCache: apiCalls === 0,
      };

      if (withheld <= 0) {
        return pageOutcome(data, 'limits', null, apiCalls);
      }

      return pageOutcome(
        data,
        'limits',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'token-budget',
          // No cursor: the list is sorted most-consumed first and is short, so
          // paging to the least-consumed limits is never the useful next step.
          // A cursor here would invite a walk that answers nothing.
          cursor: null,
          hint: `${withheld} of ${selected.length} limits were withheld to stay within the response budget. They are the least-consumed ones, since the list is sorted most-consumed first. Pass filter with a substring such as "Api" to see a specific limit.`,
        }),
        apiCalls,
      );
    },
  });
}

/**
 * Keeps `DailyApiRequests` in the result even when the filter excludes it.
 *
 * It is the limit that decides whether the *next* call succeeds, so dropping it
 * because someone filtered for "Storage" makes the answer less useful than it
 * costs nothing to keep. It is appended rather than promoted so the
 * most-consumed-first ordering of the requested limits is preserved.
 */
function withDailyApiRequests(
  selected: readonly LimitSummary[],
  all: readonly LimitSummary[],
): readonly LimitSummary[] {
  if (selected.some((summary) => summary.name === DAILY_API_REQUESTS)) return selected;
  const daily = all.find((summary) => summary.name === DAILY_API_REQUESTS);
  return daily === undefined ? selected : [...selected, daily];
}
