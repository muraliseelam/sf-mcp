/**
 * Metadata listing and org comparison. DESIGN.md §7.5, §9.2.
 *
 * The complexity rule from §7.5 is a review gate, not a suggestion: **no code
 * path may iterate components inside a loop over components.** `diffPresence`
 * below is therefore a map build plus one pass over the union of keys — O(n) on
 * a 10,000 × 10,000 comparison, where the obvious nested-scan version is 100
 * million comparisons and a tool that times out on exactly the orgs it was
 * written for.
 *
 * Everything here is pure. The API calls live in the tool.
 */

import { globToRegExp } from './describe.js';
import type { FileProperties } from './orgProvider.js';

/** One metadata component, reduced to what a model can act on. */
export interface ComponentSummary {
  type: string;
  fullName: string;
  lastModifiedDate?: string;
  lastModifiedBy?: string;
  /** Present only when the component belongs to a managed package. */
  namespacePrefix?: string;
}

export const COMPONENT_STATUSES = ['source-only', 'target-only', 'different', 'same'] as const;
export type ComponentStatus = (typeof COMPONENT_STATUSES)[number];

export interface ComponentDifference {
  type: string;
  fullName: string;
  status: Exclude<ComponentStatus, 'same'>;
  sourceLastModified?: string;
  targetLastModified?: string;
}

export interface PresenceDiff {
  differences: readonly ComponentDifference[];
  /** Components present in both with the same `lastModifiedDate`. */
  identicalCount: number;
  sourceCount: number;
  targetCount: number;
}

/**
 * Reduces a `listMetadata` row.
 *
 * Rows without a `fullName` are dropped rather than emitted with a placeholder:
 * a component we cannot name is a component a model cannot retrieve, and a row
 * that says `"unknown"` invites it to try.
 */
export function toComponentSummary(raw: unknown): ComponentSummary | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const properties = raw as Partial<FileProperties>;
  const type = properties.type;
  const fullName = properties.fullName;
  if (typeof type !== 'string' || type.length === 0) return null;
  if (typeof fullName !== 'string' || fullName.length === 0) return null;

  const summary: ComponentSummary = { type, fullName };
  if (typeof properties.lastModifiedDate === 'string') {
    summary.lastModifiedDate = properties.lastModifiedDate;
  }
  if (typeof properties.lastModifiedByName === 'string') {
    summary.lastModifiedBy = properties.lastModifiedByName;
  }
  if (typeof properties.namespacePrefix === 'string' && properties.namespacePrefix.length > 0) {
    summary.namespacePrefix = properties.namespacePrefix;
  }
  return summary;
}

/**
 * Normalises a whole `listMetadata` response.
 *
 * Sorted by `fullName` so that paging is stable: the Metadata API does not
 * promise an order, and an unordered listing behind a cursor would return some
 * components twice and others never.
 */
export function toComponentSummaries(
  rows: readonly FileProperties[] | undefined,
): readonly ComponentSummary[] {
  if (!Array.isArray(rows)) return [];
  const summaries: ComponentSummary[] = [];
  for (const row of rows as readonly unknown[]) {
    const summary = toComponentSummary(row);
    if (summary !== null) summaries.push(summary);
  }
  return summaries.sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0));
}

export interface ComponentFilter {
  /** Substring, or a glob when it contains `*` or `?`. */
  namePattern?: string | undefined;
  /** ISO-8601; components modified strictly after this survive. */
  modifiedSince?: string | undefined;
}

/**
 * Applies the narrowing parameters.
 *
 * A component with no `lastModifiedDate` **survives** a `modifiedSince` filter.
 * Excluding it would be a guess in the unsafe direction: "this component has not
 * changed" is a claim, and we have no evidence for it.
 */
export function filterComponents(
  components: readonly ComponentSummary[],
  filter: ComponentFilter,
): readonly ComponentSummary[] {
  const matchName = compileNameMatcher(filter.namePattern);
  const since = parseTimestamp(filter.modifiedSince);

  return components.filter((component) => {
    if (!matchName(component.fullName)) return false;
    if (since === null) return true;
    const modified = parseTimestamp(component.lastModifiedDate);
    return modified === null || modified > since;
  });
}

export function compileNameMatcher(pattern: string | undefined): (value: string) => boolean {
  const trimmed = pattern?.trim() ?? '';
  if (trimmed.length === 0) return () => true;
  if (/[*?]/.test(trimmed)) {
    const regex = globToRegExp(trimmed);
    return (value) => regex.test(value);
  }
  const needle = trimmed.toLowerCase();
  return (value) => value.toLowerCase().includes(needle);
}

/**
 * Compares two orgs by presence and modification date. **O(n)** in the total
 * number of components.
 *
 * `different` here means "the `lastModifiedDate` differs", which is a cheap
 * proxy and not proof that the content differs — a save with no edit moves the
 * date. The tool description says so, because a model that believes this is a
 * content diff will report changes that do not exist.
 */
export function diffPresence(
  source: readonly ComponentSummary[],
  target: readonly ComponentSummary[],
): PresenceDiff {
  const sourceByKey = new Map<string, ComponentSummary>();
  for (const component of source) sourceByKey.set(keyOf(component), component);

  const targetByKey = new Map<string, ComponentSummary>();
  for (const component of target) targetByKey.set(keyOf(component), component);

  const differences: ComponentDifference[] = [];
  let identicalCount = 0;

  // One pass over the union. Sorted for stable paging, which matters because
  // this list is what a cursor walks.
  const keys = [...new Set([...sourceByKey.keys(), ...targetByKey.keys()])].sort();

  for (const key of keys) {
    const inSource = sourceByKey.get(key);
    const inTarget = targetByKey.get(key);

    if (inSource !== undefined && inTarget === undefined) {
      differences.push(difference(inSource, 'source-only', inSource, undefined));
      continue;
    }
    if (inSource === undefined && inTarget !== undefined) {
      differences.push(difference(inTarget, 'target-only', undefined, inTarget));
      continue;
    }
    if (inSource === undefined || inTarget === undefined) continue;

    if (inSource.lastModifiedDate === inTarget.lastModifiedDate) {
      identicalCount += 1;
    } else {
      differences.push(difference(inSource, 'different', inSource, inTarget));
    }
  }

  return {
    differences,
    identicalCount,
    sourceCount: sourceByKey.size,
    targetCount: targetByKey.size,
  };
}

export function keyOf(component: { type: string; fullName: string }): string {
  return `${component.type}:${component.fullName}`;
}

function difference(
  identity: ComponentSummary,
  status: Exclude<ComponentStatus, 'same'>,
  inSource: ComponentSummary | undefined,
  inTarget: ComponentSummary | undefined,
): ComponentDifference {
  const entry: ComponentDifference = {
    type: identity.type,
    fullName: identity.fullName,
    status,
  };
  if (inSource?.lastModifiedDate !== undefined)
    entry.sourceLastModified = inSource.lastModifiedDate;
  if (inTarget?.lastModifiedDate !== undefined)
    entry.targetLastModified = inTarget.lastModifiedDate;
  return entry;
}

/**
 * Parses a timestamp, returning `null` for anything unparseable.
 *
 * `null` rather than a throw, because the caller's fallback — keep the component
 * — is the conservative one, and a malformed date in one of 10,000 rows should
 * not fail the whole listing.
 */
export function parseTimestamp(value: string | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Splits metadata types into `listMetadata` calls of at most three queries, the
 * API's per-call maximum (§7.5).
 */
export const LIST_METADATA_BATCH_SIZE = 3;

export function batchTypes(types: readonly string[]): readonly (readonly string[])[] {
  const batches: string[][] = [];
  for (let index = 0; index < types.length; index += LIST_METADATA_BATCH_SIZE) {
    batches.push(types.slice(index, index + LIST_METADATA_BATCH_SIZE));
  }
  return batches;
}
