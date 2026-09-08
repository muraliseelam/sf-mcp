/**
 * Describe reduction and field ranking. DESIGN.md §7.4.
 *
 * A 900-field `Account` describe is roughly 400 KB of JSON. Returning it is not
 * a truncation problem, it is a *usefulness* problem: a model asked "what fields
 * does Account have" wants the object's character and the handful of fields it
 * will actually reference, and a model that receives 400 KB has no session left
 * to use them in.
 *
 * So the default answer is a **shape**, not a schema dump, and the ranking below
 * decides what survives the budget. Everything here is pure: it takes a describe
 * result and returns plain data, so all of it is tested against fixtures with no
 * network.
 */

import type { DescribeFieldResult, DescribeSObjectResult } from './orgProvider.js';

/**
 * Fields Salesforce maintains rather than the user.
 *
 * Ranked last and therefore dropped first, because a model almost never needs
 * `LastViewedDate` and always needs the budget it would consume. Matched
 * case-insensitively against the exact name or a prefix, not by substring: a
 * custom `CreatedBy_Manager__c` is a real field and must not be demoted.
 */
const AUDIT_FIELD_NAMES: ReadonlySet<string> = new Set([
  'createddate',
  'createdbyid',
  'lastmodifieddate',
  'lastmodifiedbyid',
  'systemmodstamp',
  'lastactivitydate',
  'lastvieweddate',
  'lastreferenceddate',
  'isdeleted',
  'ownerid',
]);

/** Priority bands from §7.4. Lower sorts first. */
export const FIELD_RANKS = {
  identity: 0,
  required: 1,
  relationship: 2,
  custom: 3,
  standard: 4,
  audit: 5,
} as const;

export type FieldRank = (typeof FIELD_RANKS)[keyof typeof FIELD_RANKS];

/** The per-field payload. Never the full picklist value array by default. */
export interface FieldSummary {
  name: string;
  label: string;
  type: string;
  required?: boolean;
  unique?: boolean;
  externalId?: boolean;
  referenceTo?: readonly string[];
  picklistValueCount?: number;
}

export interface ObjectShape {
  name: string;
  label: string;
  custom: boolean;
  createable: boolean;
  updateable: boolean;
  deletable: boolean;
  queryable: boolean;
  fieldCount: number;
  recordTypeCount: number;
  childRelationshipCount: number;
  /** `{ "string": 310, "picklist": 120, … }` — one line that says what this object is. */
  fieldsByType: Record<string, number>;
}

/**
 * Object-level facts, all of them cheap and none of them per-field.
 *
 * Every boolean defaults to `false` rather than being omitted: a model reading
 * `createable: false` knows something, and a model reading a missing key knows
 * nothing but might assume `true`.
 */
export function summarizeObject(describe: DescribeSObjectResult): ObjectShape {
  const fields = normalizeFields(describe.fields);
  return {
    name: describe.name,
    label: describe.label ?? describe.name,
    custom: describe.custom === true,
    createable: describe.createable === true,
    updateable: describe.updateable === true,
    deletable: describe.deletable === true,
    queryable: describe.queryable !== false,
    fieldCount: fields.length,
    recordTypeCount: countOf(describe.recordTypeInfos),
    childRelationshipCount: countOf(describe.childRelationships),
    fieldsByType: countFieldsByType(fields),
  };
}

export function countFieldsByType(fields: readonly DescribeFieldResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const field of fields) {
    const type = field.type ?? 'unknown';
    counts[type] = (counts[type] ?? 0) + 1;
  }
  // Sorted by descending count so the object's dominant character is first even
  // if the caller only reads the head of the object.
  return Object.fromEntries(
    Object.entries(counts).sort((a, b) => b[1] - a[1] || compare(a[0], b[0])),
  );
}

/**
 * Drops anything that is not a usable field record.
 *
 * A describe is supposed to be an array of objects each with a `name`. Orgs with
 * unusual permissions, and proxies that reshape JSON, have been known to return
 * `null` entries or a non-array. Filtering here means every function downstream
 * can assume a `name` exists instead of guarding for it individually.
 */
export function normalizeFields(
  fields: readonly DescribeFieldResult[] | undefined,
): readonly DescribeFieldResult[] {
  if (!Array.isArray(fields)) return [];
  return fields.filter(
    (field): field is DescribeFieldResult =>
      typeof field === 'object' &&
      field !== null &&
      typeof (field as DescribeFieldResult).name === 'string' &&
      (field as DescribeFieldResult).name.length > 0,
  );
}

export function toFieldSummary(field: DescribeFieldResult): FieldSummary {
  const summary: FieldSummary = {
    name: field.name,
    label: field.label ?? field.name,
    type: field.type ?? 'unknown',
  };
  if (isRequired(field)) summary.required = true;
  if (field.unique === true) summary.unique = true;
  if (field.externalId === true) summary.externalId = true;

  const references = (field.referenceTo ?? []).filter((name) => typeof name === 'string');
  if (references.length > 0) summary.referenceTo = references;

  // The count, never the values. 900 fields × 50 picklist values is the exact
  // payload this whole module exists to avoid; `fieldFilter` + `verbose` is the
  // way to ask for the values of the one picklist that matters.
  if (Array.isArray(field.picklistValues) && field.picklistValues.length > 0) {
    summary.picklistValueCount = field.picklistValues.length;
  }
  return summary;
}

/**
 * A field is required when the org will refuse a record without it: not
 * nillable, not defaulted for you, and something you are allowed to set.
 * Formula and system fields are `nillable: false` too, which is why
 * `createable` is part of the test rather than an afterthought.
 */
export function isRequired(field: DescribeFieldResult): boolean {
  return field.nillable === false && field.defaultedOnCreate !== true && field.createable === true;
}

export function isAuditField(field: DescribeFieldResult): boolean {
  return AUDIT_FIELD_NAMES.has(field.name.toLowerCase());
}

export function rankOf(field: DescribeFieldResult): FieldRank {
  if (isAuditField(field)) return FIELD_RANKS.audit;
  if (
    field.name === 'Id' ||
    field.nameField === true ||
    field.externalId === true ||
    field.unique === true
  ) {
    return FIELD_RANKS.identity;
  }
  if (isRequired(field)) return FIELD_RANKS.required;
  if (field.type === 'reference') return FIELD_RANKS.relationship;
  if (field.custom === true) return FIELD_RANKS.custom;
  return FIELD_RANKS.standard;
}

/**
 * Orders fields so that what survives truncation is what a model needs.
 *
 * Stable within a band by name, so the same describe always produces the same
 * page — a ranking that reordered between calls would make a cursor meaningless.
 * `Id` is pinned ahead of everything else in its band because a model that gets
 * a field list without `Id` cannot write a query against it.
 */
export function rankFields(fields: readonly DescribeFieldResult[]): readonly DescribeFieldResult[] {
  return [...fields].sort((a, b) => {
    const rankDelta = rankOf(a) - rankOf(b);
    if (rankDelta !== 0) return rankDelta;
    if (a.name === 'Id') return -1;
    if (b.name === 'Id') return 1;
    return compare(a.name, b.name);
  });
}

/**
 * Matches a field against `fieldFilter`: a case-insensitive substring, or a glob
 * when the pattern contains `*` or `?`.
 *
 * Both name and label are matched, because a model that has seen a Setup
 * screenshot knows "Annual Revenue" and not `AnnualRevenue`.
 */
export function matchesFieldFilter(field: DescribeFieldResult, filter: string): boolean {
  const pattern = filter.trim();
  if (pattern.length === 0) return true;

  const haystacks = [field.name, field.label ?? ''];
  if (/[*?]/.test(pattern)) {
    const regex = globToRegExp(pattern);
    return haystacks.some((value) => regex.test(value));
  }
  const needle = pattern.toLowerCase();
  return haystacks.some((value) => value.toLowerCase().includes(needle));
}

/**
 * Compiles a glob to an anchored regular expression.
 *
 * Every character except `*` and `?` is escaped, so a filter is data and cannot
 * become a pattern — a caller-supplied `(a{2,})+$` must not turn into a
 * catastrophic backtrack against 900 field names.
 */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split('')
    .map((character) => {
      if (character === '*') return '.*';
      if (character === '?') return '.';
      return character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`, 'i');
}

function countOf(value: readonly unknown[] | undefined): number {
  return Array.isArray(value) ? value.length : 0;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
