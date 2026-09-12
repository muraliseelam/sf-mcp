/**
 * Describe shaping and field ranking. DESIGN.md §7.4.
 *
 * These functions were only ever exercised through `describe_object`, which
 * reaches the common paths and none of the edges. The project conventions
 * (`openspec/project.md`) ask for a unit test
 * per exported function, and the edges here are the ones that decide *what
 * survives truncation* on a 900-field object — so they are worth testing
 * directly rather than through a tool that might stop calling them.
 */

import { describe, expect, it } from 'vitest';

import {
  FIELD_RANKS,
  countFieldsByType,
  globToRegExp,
  isAuditField,
  isRequired,
  matchesFieldFilter,
  normalizeFields,
  rankFields,
  rankOf,
  summarizeObject,
  toFieldSummary,
} from '../../src/salesforce/describe.js';
import type { DescribeFieldResult } from '../../src/salesforce/orgProvider.js';
import { hugeDescribe } from '../fixtures/orgFixtures.js';

function field(overrides: Partial<DescribeFieldResult> & { name: string }): DescribeFieldResult {
  return overrides;
}

describe('summarizeObject', () => {
  it('reports every boolean explicitly rather than omitting the false ones', () => {
    // A model reading `createable: false` knows something; a model reading a
    // missing key knows nothing and may assume true.
    const shape = summarizeObject({ name: 'Custom__c' });

    expect(shape).toMatchObject({
      name: 'Custom__c',
      label: 'Custom__c',
      custom: false,
      createable: false,
      updateable: false,
      deletable: false,
      fieldCount: 0,
      recordTypeCount: 0,
      childRelationshipCount: 0,
    });
  });

  it('treats a missing `queryable` as queryable, and an explicit false as not', () => {
    // Asymmetric on purpose: almost every object is queryable, and the field is
    // absent far more often than it is false.
    expect(summarizeObject({ name: 'A' }).queryable).toBe(true);
    expect(summarizeObject({ name: 'A', queryable: false }).queryable).toBe(false);
  });

  it('counts record types and child relationships without listing them', () => {
    const shape = summarizeObject({
      name: 'Account',
      recordTypeInfos: [{}, {}, {}],
      childRelationships: [{}, {}],
    });

    expect(shape.recordTypeCount).toBe(3);
    expect(shape.childRelationshipCount).toBe(2);
  });

  it('counts nothing when the org sends the wrong type entirely', () => {
    const shape = summarizeObject({
      name: 'Account',
      recordTypeInfos: 'lots' as unknown as undefined,
      fields: 'many' as unknown as undefined,
    });

    expect(shape.recordTypeCount).toBe(0);
    expect(shape.fieldCount).toBe(0);
  });

  it('summarises a 900-field describe without touching a field body', () => {
    const shape = summarizeObject(hugeDescribe());

    expect(shape.fieldCount).toBe(900);
    // The dominant type comes first, so a reader who sees only the head of
    // `fieldsByType` still learns what the object is.
    expect(Object.keys(shape.fieldsByType)[0]).toBe('string');
  });
});

describe('countFieldsByType', () => {
  it('orders by descending count, then by name for a stable tie', () => {
    const counts = countFieldsByType([
      field({ name: 'a', type: 'picklist' }),
      field({ name: 'b', type: 'string' }),
      field({ name: 'c', type: 'string' }),
      field({ name: 'd', type: 'boolean' }),
    ]);

    expect(Object.entries(counts)).toEqual([
      ['string', 2],
      ['boolean', 1],
      ['picklist', 1],
    ]);
  });

  it('buckets a field with no type as "unknown" rather than dropping it', () => {
    expect(countFieldsByType([field({ name: 'a' })])).toEqual({ unknown: 1 });
  });
});

describe('normalizeFields', () => {
  it('drops nulls, non-objects and nameless entries', () => {
    const fields = normalizeFields([
      null,
      42,
      { name: '' },
      { label: 'no name' },
      { name: 'Real__c' },
    ] as unknown as DescribeFieldResult[]);

    expect(fields).toEqual([{ name: 'Real__c' }]);
  });

  it('returns nothing for a response that is not an array at all', () => {
    expect(normalizeFields(undefined)).toEqual([]);
    expect(normalizeFields('fields' as unknown as DescribeFieldResult[])).toEqual([]);
  });
});

describe('toFieldSummary', () => {
  it('emits the picklist value count, never the values', () => {
    // 900 fields × 50 values is the exact payload §7.4 exists to avoid.
    const summary = toFieldSummary(
      field({
        name: 'Status__c',
        type: 'picklist',
        picklistValues: [{ value: 'New' }, { value: 'Open' }, { value: 'Closed' }],
      }),
    );

    expect(summary.picklistValueCount).toBe(3);
    expect(JSON.stringify(summary)).not.toContain('Closed');
  });

  it('omits an empty picklist rather than reporting a count of zero', () => {
    expect(toFieldSummary(field({ name: 'A', picklistValues: [] })).picklistValueCount).toBe(
      undefined,
    );
  });

  it('falls back to the name for a missing label and "unknown" for a missing type', () => {
    expect(toFieldSummary(field({ name: 'A' }))).toEqual({
      name: 'A',
      label: 'A',
      type: 'unknown',
    });
  });

  it('keeps only string entries in referenceTo', () => {
    const summary = toFieldSummary(
      field({
        name: 'AccountId',
        type: 'reference',
        referenceTo: ['Account', null, 7] as unknown as string[],
      }),
    );

    expect(summary.referenceTo).toEqual(['Account']);
  });

  it('omits referenceTo entirely when nothing usable survives', () => {
    const summary = toFieldSummary(
      field({ name: 'X', referenceTo: [null] as unknown as string[] }),
    );

    expect(summary.referenceTo).toBeUndefined();
  });

  it('flags required, unique and external-id fields', () => {
    const summary = toFieldSummary(
      field({ name: 'Key__c', nillable: false, createable: true, unique: true, externalId: true }),
    );

    expect(summary).toMatchObject({ required: true, unique: true, externalId: true });
  });
});

describe('isRequired', () => {
  it('needs all three conditions, so a formula field is not "required"', () => {
    // Formula and system fields are `nillable: false` too; without the
    // `createable` test every one of them would be reported as required.
    expect(isRequired(field({ name: 'F', nillable: false, createable: false }))).toBe(false);
    expect(
      isRequired(field({ name: 'F', nillable: false, createable: true, defaultedOnCreate: true })),
    ).toBe(false);
    expect(isRequired(field({ name: 'F', nillable: false, createable: true }))).toBe(true);
    expect(isRequired(field({ name: 'F', nillable: true, createable: true }))).toBe(false);
  });
});

describe('rankOf and rankFields', () => {
  it('ranks audit fields last, whatever else they look like', () => {
    // Dropped first under pressure: a model almost never needs SystemModstamp.
    expect(rankOf(field({ name: 'SystemModstamp' }))).toBe(FIELD_RANKS.audit);
    expect(rankOf(field({ name: 'CreatedById', unique: true }))).toBe(FIELD_RANKS.audit);
    expect(isAuditField(field({ name: 'lastmodifieddate' }))).toBe(true);
    expect(isAuditField(field({ name: 'Amount' }))).toBe(false);
  });

  it('ranks identity, then required, then relationship, then custom, then standard', () => {
    expect(rankOf(field({ name: 'Id' }))).toBe(FIELD_RANKS.identity);
    expect(rankOf(field({ name: 'Name', nameField: true }))).toBe(FIELD_RANKS.identity);
    expect(rankOf(field({ name: 'Key__c', externalId: true }))).toBe(FIELD_RANKS.identity);
    expect(rankOf(field({ name: 'R__c', nillable: false, createable: true }))).toBe(
      FIELD_RANKS.required,
    );
    expect(rankOf(field({ name: 'AccountId', type: 'reference' }))).toBe(FIELD_RANKS.relationship);
    expect(rankOf(field({ name: 'C__c', custom: true }))).toBe(FIELD_RANKS.custom);
    expect(rankOf(field({ name: 'Phone' }))).toBe(FIELD_RANKS.standard);
  });

  it('pins Id ahead of everything in its band', () => {
    // A field list without Id cannot be queried against.
    const ranked = rankFields([
      field({ name: 'AlphaKey__c', externalId: true }),
      field({ name: 'Id' }),
      field({ name: 'Name', nameField: true }),
    ]);

    expect(ranked.map((entry) => entry.name)).toEqual(['Id', 'AlphaKey__c', 'Name']);
  });

  it('is stable: the same describe always ranks the same way', () => {
    const fields = hugeDescribe(80).fields ?? [];

    expect(rankFields(fields).map((entry) => entry.name)).toEqual(
      rankFields([...fields].reverse()).map((entry) => entry.name),
    );
  });

  it('does not mutate the array it was given', () => {
    const fields = [field({ name: 'Zeta' }), field({ name: 'Alpha' })];
    rankFields(fields);

    expect(fields.map((entry) => entry.name)).toEqual(['Zeta', 'Alpha']);
  });
});

describe('matchesFieldFilter', () => {
  const revenue = field({ name: 'AnnualRevenue', label: 'Annual Revenue' });

  it('matches the label as well as the name', () => {
    // A model that has seen a Setup screen knows "Annual Revenue", not the
    // API name.
    expect(matchesFieldFilter(revenue, 'annual revenue')).toBe(true);
    expect(matchesFieldFilter(revenue, 'annualrev')).toBe(true);
  });

  it('is case-insensitive for substrings', () => {
    expect(matchesFieldFilter(revenue, 'REVENUE')).toBe(true);
  });

  it('switches to glob semantics when the pattern has * or ?', () => {
    expect(matchesFieldFilter(revenue, 'Annual*')).toBe(true);
    expect(matchesFieldFilter(revenue, '*Revenue')).toBe(true);
    expect(matchesFieldFilter(revenue, 'Annual?evenue')).toBe(true);
    // A glob is anchored, so a bare substring under glob rules does not match.
    expect(matchesFieldFilter(revenue, 'Revenue*')).toBe(false);
  });

  it('matches everything for an empty or whitespace filter', () => {
    expect(matchesFieldFilter(revenue, '')).toBe(true);
    expect(matchesFieldFilter(revenue, '   ')).toBe(true);
  });

  it('matches on the name when the field has no label', () => {
    expect(matchesFieldFilter(field({ name: 'Foo__c' }), 'foo')).toBe(true);
    expect(matchesFieldFilter(field({ name: 'Foo__c' }), 'bar')).toBe(false);
  });
});

describe('globToRegExp', () => {
  it('escapes everything that is not * or ?, so a filter cannot become a pattern', () => {
    // A caller-supplied `(a{2,})+$` must not turn into a catastrophic backtrack
    // against 900 field names.
    const regex = globToRegExp('(a{2,})+$');

    expect(regex.test('(a{2,})+$')).toBe(true);
    expect(regex.test('aaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
  });

  it('anchors both ends', () => {
    expect(globToRegExp('Foo').test('xFoox')).toBe(false);
    expect(globToRegExp('Foo').test('Foo')).toBe(true);
  });

  it('treats a dot as a literal dot', () => {
    expect(globToRegExp('a.c').test('abc')).toBe(false);
    expect(globToRegExp('a.c').test('a.c')).toBe(true);
  });
});
