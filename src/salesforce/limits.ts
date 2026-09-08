/**
 * Org limits. DESIGN.md §9.2, §10, and failure row 12.
 *
 * The REST `/limits` resource is the cheapest useful call in the API and does
 * not itself consume a daily API request, which is why this server can afford to
 * surface `meta.limitsRemaining` from a cache rather than making every tool
 * guess at how much headroom it has left.
 *
 * Pure. The fetch and the caching live in the tool.
 */

import type { OrgLimit } from './orgProvider.js';

/** The limit a model asks about most, and the one row 12 gates on. */
export const DAILY_API_REQUESTS = 'DailyApiRequests';

/** Fraction of a limit consumed before it is called out as nearly exhausted. */
export const LIMIT_WARNING_THRESHOLD = 0.95;

export interface LimitSummary {
  name: string;
  max: number;
  remaining: number;
  used: number;
  /** 0–100, one decimal place. Precomputed so a model does not have to divide. */
  percentUsed: number;
}

/**
 * Normalises the `/limits` payload.
 *
 * The response is a map of limit name to `{Max, Remaining}`, and Salesforce adds
 * new limits without notice — so entries that are not that shape are skipped
 * rather than coerced. A limit reported as `used: NaN` would be worse than a
 * limit not reported at all.
 */
export function toLimitSummaries(
  limits: Readonly<Record<string, OrgLimit>> | undefined,
): readonly LimitSummary[] {
  // Through `unknown`: the payload is whatever the org sent, and a limits map
  // with a null entry in it is a real thing Salesforce has shipped.
  const source: unknown = limits;
  if (typeof source !== 'object' || source === null) return [];

  const summaries: LimitSummary[] = [];
  for (const [name, entry] of Object.entries<unknown>(source as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { Max: max, Remaining: remaining } = entry as Partial<OrgLimit>;
    if (typeof max !== 'number' || typeof remaining !== 'number') continue;
    if (!Number.isFinite(max) || !Number.isFinite(remaining)) continue;

    const used = max - remaining;
    summaries.push({
      name,
      max,
      remaining,
      used,
      percentUsed: max <= 0 ? 0 : Math.round((used / max) * 1000) / 10,
    });
  }

  // Most-consumed first: a truncated limits list is only useful if what survives
  // truncation is what is about to break.
  return summaries.sort((a, b) => b.percentUsed - a.percentUsed || compare(a.name, b.name));
}

/**
 * What is left of the daily API request budget. `null` when the org did not
 * report it — which is a real case, and different from reporting zero.
 */
export interface ApiHeadroom {
  used: number;
  max: number;
  remaining: number;
  /** 0–100, one decimal place. */
  percentUsed: number;
  /** At or above {@link LIMIT_WARNING_THRESHOLD}. Row 12 gates Tier 1 on this. */
  exhausted: boolean;
}

/**
 * Reads the daily request budget out of a `/limits` payload (row 12).
 *
 * Returns `null` rather than a zeroed struct when the limit is absent or
 * malformed: "we do not know" and "there is none left" must not be the same
 * value, because one of them is a reason to refuse a Tier 1 call and the other
 * is not.
 */
export function apiHeadroom(
  limits: Readonly<Record<string, OrgLimit>> | undefined,
): ApiHeadroom | null {
  const entry = toLimitSummaries(limits).find((summary) => summary.name === DAILY_API_REQUESTS);
  if (entry === undefined || entry.max <= 0) return null;

  return {
    used: entry.used,
    max: entry.max,
    remaining: entry.remaining,
    percentUsed: entry.percentUsed,
    exhausted: entry.used / entry.max >= LIMIT_WARNING_THRESHOLD,
  };
}

export function filterLimits(
  summaries: readonly LimitSummary[],
  filter: string | undefined,
): readonly LimitSummary[] {
  const needle = filter?.trim().toLowerCase() ?? '';
  if (needle.length === 0) return summaries;
  return summaries.filter((summary) => summary.name.toLowerCase().includes(needle));
}

/** Limits at or above {@link LIMIT_WARNING_THRESHOLD}, for the model to relay. */
export function nearlyExhausted(summaries: readonly LimitSummary[]): readonly string[] {
  return summaries
    .filter((summary) => summary.max > 0 && summary.used / summary.max >= LIMIT_WARNING_THRESHOLD)
    .map((summary) => summary.name);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
