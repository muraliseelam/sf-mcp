/**
 * Apex listing and coverage. DESIGN.md §7.5, §10.
 *
 * `list_apex_classes` on a 5,000-class org returns **name and size** by default
 * and nothing else. The bodies are the point of the restraint: 5,000 Apex bodies
 * is tens of megabytes, and a model asking "what classes are there" wants the
 * index, not the library.
 *
 * Coverage is sorted **worst first** for the same reason failures come before
 * successes in a deploy: a truncated coverage list is only useful if what
 * survives truncation is what you need to act on.
 *
 * Pure. The queries live in the tools.
 */

import { escapeSoqlString } from '../soql/guard.js';
import { compileNameMatcher } from './metadata.js';

/** Row shape of the Tooling `ApexClass` query this server issues. */
export interface ApexClassRow {
  Id?: string;
  Name?: string;
  NamespacePrefix?: string | null;
  ApiVersion?: number;
  LengthWithoutComments?: number;
  LastModifiedDate?: string;
  Status?: string;
}

export interface ApexClassSummary {
  name: string;
  /** Characters excluding comments — the org's own measure, not ours. */
  length?: number;
  lastModifiedDate?: string;
  apiVersion?: number;
  namespacePrefix?: string;
  status?: string;
}

/**
 * Builds the Tooling query.
 *
 * The `namePattern` is **not** pushed into the SOQL when it contains glob
 * characters: `LIKE` and glob semantics differ, and translating one into the
 * other silently changes which classes are returned. Globs are applied in
 * memory; plain substrings become a `LIKE`, which the org can index.
 *
 * The value is escaped through the same function the SOQL guard uses for binds,
 * so there is exactly one implementation of "make this string safe to embed".
 */
export function buildApexClassQuery(input: {
  namePattern?: string | undefined;
  modifiedSince?: string | undefined;
  includeBodyStats?: boolean | undefined;
}): string {
  const columns = ['Id', 'Name', 'NamespacePrefix', 'LastModifiedDate'];
  if (input.includeBodyStats === true)
    columns.push('ApiVersion', 'LengthWithoutComments', 'Status');

  const conditions: string[] = [];
  const pattern = input.namePattern?.trim() ?? '';
  if (pattern.length > 0 && !/[*?]/.test(pattern)) {
    conditions.push(`Name LIKE '%${escapeSoqlString(pattern)}%'`);
  }
  const since = input.modifiedSince?.trim() ?? '';
  if (since.length > 0) {
    // A date literal, not a quoted string: SOQL rejects a quoted datetime.
    conditions.push(`LastModifiedDate > ${escapeDateLiteral(since)}`);
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  // `ORDER BY Name` is what makes the cursor walk stable across pages.
  return `SELECT ${columns.join(', ')} FROM ApexClass${where} ORDER BY Name`;
}

/**
 * Validates a caller-supplied timestamp before it becomes a SOQL date literal.
 *
 * Date literals are unquoted, so they cannot be escaped the way a string is —
 * the only safe move is to refuse anything that is not a plain ISO-8601
 * timestamp. Rejecting is done by the caller against this predicate.
 */
export function isIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/.test(value);
}

function escapeDateLiteral(value: string): string {
  if (!isIsoTimestamp(value)) {
    throw new Error(
      `modifiedSince must be an ISO-8601 timestamp such as 2026-01-31T00:00:00Z; received "${value}".`,
    );
  }
  // Date-only literals are valid SOQL for a Date field but not for a Datetime;
  // widening to midnight UTC keeps the comparison meaningful either way.
  return value.includes('T') ? value : `${value}T00:00:00Z`;
}

export function toApexClassSummary(row: unknown): ApexClassSummary {
  const record = (typeof row === 'object' && row !== null ? row : {}) as ApexClassRow;
  const summary: ApexClassSummary = {
    name: typeof record.Name === 'string' && record.Name.length > 0 ? record.Name : 'unknown',
  };
  if (
    typeof record.LengthWithoutComments === 'number' &&
    Number.isFinite(record.LengthWithoutComments)
  ) {
    summary.length = record.LengthWithoutComments;
  }
  if (typeof record.LastModifiedDate === 'string') {
    summary.lastModifiedDate = record.LastModifiedDate;
  }
  if (typeof record.ApiVersion === 'number' && Number.isFinite(record.ApiVersion)) {
    summary.apiVersion = record.ApiVersion;
  }
  if (typeof record.NamespacePrefix === 'string' && record.NamespacePrefix.length > 0) {
    summary.namespacePrefix = record.NamespacePrefix;
  }
  if (typeof record.Status === 'string' && record.Status.length > 0) summary.status = record.Status;
  return summary;
}

/** Applies a glob `namePattern` the query could not express. */
export function filterApexClasses(
  classes: readonly ApexClassSummary[],
  namePattern: string | undefined,
): readonly ApexClassSummary[] {
  const matches = compileNameMatcher(namePattern);
  return classes.filter((entry) => matches(entry.name));
}

// --- Coverage ----------------------------------------------------------------

export interface CoverageRow {
  ApexClassOrTrigger?: { Name?: string } | null;
  NumLinesCovered?: number;
  NumLinesUncovered?: number;
}

export interface CoverageEntry {
  name: string;
  covered: number;
  uncovered: number;
  /** 0–100, one decimal place. `100` when a class has no executable lines. */
  percent: number;
}

/**
 * Per-class coverage, **worst first**.
 *
 * A class with no executable lines is reported as 100%: that is how Salesforce
 * counts it toward the org-wide figure, and reporting it as 0% would send a
 * model off writing tests for an interface.
 */
export function toCoverageEntries(rows: readonly unknown[] | undefined): readonly CoverageEntry[] {
  if (!Array.isArray(rows)) return [];

  const entries: CoverageEntry[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const record = row as CoverageRow;
    const name = record.ApexClassOrTrigger?.Name;
    if (typeof name !== 'string' || name.length === 0) continue;

    const covered = Number.isFinite(record.NumLinesCovered)
      ? (record.NumLinesCovered as number)
      : 0;
    const uncovered = Number.isFinite(record.NumLinesUncovered)
      ? (record.NumLinesUncovered as number)
      : 0;
    const total = covered + uncovered;

    entries.push({
      name,
      covered,
      uncovered,
      percent: total === 0 ? 100 : Math.round((covered / total) * 1000) / 10,
    });
  }

  return entries.sort((a, b) => a.percent - b.percent || compare(a.name, b.name));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
