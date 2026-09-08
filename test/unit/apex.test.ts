/**
 * Apex listing and coverage shaping. DESIGN.md §7.5, §10.
 *
 * Two decisions here are load-bearing and only visible from a direct test:
 *
 *  - a glob `namePattern` is **not** pushed into SOQL as a `LIKE`, because the
 *    two have different semantics and translating one into the other silently
 *    changes which classes come back;
 *  - `modifiedSince` becomes an **unquoted** SOQL date literal, which cannot be
 *    escaped the way a string can — so anything that is not plain ISO-8601 is
 *    refused rather than embedded.
 */

import { describe, expect, it } from 'vitest';

import {
  buildApexClassQuery,
  filterApexClasses,
  isIsoTimestamp,
  toApexClassSummary,
  toCoverageEntries,
} from '../../src/salesforce/apex.js';

describe('buildApexClassQuery', () => {
  it('selects the index columns by default and nothing about the body', () => {
    // 5,000 Apex bodies is tens of megabytes; a model asking "what classes are
    // there" wants the index, not the library.
    const soql = buildApexClassQuery({});

    expect(soql).toBe(
      'SELECT Id, Name, NamespacePrefix, LastModifiedDate FROM ApexClass ORDER BY Name',
    );
  });

  it('adds the size columns only when body stats are asked for', () => {
    const soql = buildApexClassQuery({ includeBodyStats: true });

    expect(soql).toContain('LengthWithoutComments');
    expect(soql).toContain('ApiVersion');
    expect(soql).toContain('Status');
  });

  it('pushes a plain substring into a LIKE the org can index', () => {
    expect(buildApexClassQuery({ namePattern: 'Service' })).toContain(
      "WHERE Name LIKE '%Service%'",
    );
  });

  it('does NOT push a glob into SOQL, because LIKE and glob differ', () => {
    // Translating `Account*` into `LIKE '%Account*%'` would look like it worked
    // and quietly return the wrong classes. The glob is applied in memory.
    const soql = buildApexClassQuery({ namePattern: 'Account*' });

    expect(soql).not.toContain('LIKE');
    expect(soql).not.toContain('WHERE');
  });

  it('escapes a substring through the same function the SOQL guard uses', () => {
    const soql = buildApexClassQuery({ namePattern: "O'Brien" });

    expect(soql).toContain("LIKE '%O\\'Brien%'");
  });

  it('emits modifiedSince as an unquoted date literal', () => {
    // A quoted datetime is a SOQL syntax error, so this cannot be a string.
    const soql = buildApexClassQuery({ modifiedSince: '2026-01-31T00:00:00Z' });

    expect(soql).toContain('LastModifiedDate > 2026-01-31T00:00:00Z');
    expect(soql).not.toContain("'2026-01-31");
  });

  it('widens a date-only value to midnight UTC so it works for a Datetime field', () => {
    expect(buildApexClassQuery({ modifiedSince: '2026-01-31' })).toContain(
      'LastModifiedDate > 2026-01-31T00:00:00Z',
    );
  });

  it('refuses a modifiedSince that is not ISO-8601, rather than embedding it', () => {
    // Unquoted means unescapable; refusing is the only safe move.
    expect(() => buildApexClassQuery({ modifiedSince: "2026-01-01 OR Name != ''" })).toThrow(
      /ISO-8601/,
    );
  });

  it('combines both conditions with AND', () => {
    const soql = buildApexClassQuery({
      namePattern: 'Service',
      modifiedSince: '2026-01-31T00:00:00Z',
    });

    expect(soql).toContain(' AND ');
    expect(soql.endsWith('ORDER BY Name')).toBe(true);
  });

  it('ignores a whitespace-only pattern', () => {
    expect(buildApexClassQuery({ namePattern: '  ' })).not.toContain('WHERE');
  });
});

describe('isIsoTimestamp', () => {
  it('accepts the shapes Salesforce accepts', () => {
    expect(isIsoTimestamp('2026-01-31')).toBe(true);
    expect(isIsoTimestamp('2026-01-31T10:00:00Z')).toBe(true);
    expect(isIsoTimestamp('2026-01-31T10:00:00.123Z')).toBe(true);
    expect(isIsoTimestamp('2026-01-31T10:00:00+01:00')).toBe(true);
  });

  it('rejects anything with room for an injection', () => {
    expect(isIsoTimestamp('2026-01-31T10:00:00Z OR Id != null')).toBe(false);
    expect(isIsoTimestamp('yesterday')).toBe(false);
    expect(isIsoTimestamp('')).toBe(false);
  });
});

describe('toApexClassSummary', () => {
  it('names an unnameable row "unknown" rather than crashing', () => {
    expect(toApexClassSummary(null)).toEqual({ name: 'unknown' });
    expect(toApexClassSummary({})).toEqual({ name: 'unknown' });
    expect(toApexClassSummary('AccountService')).toEqual({ name: 'unknown' });
  });

  it('keeps only the fields the org actually sent, with the right types', () => {
    expect(
      toApexClassSummary({
        Name: 'AccountService',
        LengthWithoutComments: 'lots',
        ApiVersion: Number.NaN,
        NamespacePrefix: '',
        Status: '',
      }),
    ).toEqual({ name: 'AccountService' });
  });

  it('carries every field through when they are all present and well-typed', () => {
    expect(
      toApexClassSummary({
        Name: 'AccountService',
        LengthWithoutComments: 4_200,
        LastModifiedDate: '2026-01-01T00:00:00.000Z',
        ApiVersion: 62,
        NamespacePrefix: 'acme',
        Status: 'Active',
      }),
    ).toEqual({
      name: 'AccountService',
      length: 4_200,
      lastModifiedDate: '2026-01-01T00:00:00.000Z',
      apiVersion: 62,
      namespacePrefix: 'acme',
      status: 'Active',
    });
  });
});

describe('filterApexClasses', () => {
  const classes = [
    { name: 'AccountService' },
    { name: 'AccountServiceTest' },
    { name: 'BillingService' },
  ];

  it('applies a glob the query could not express', () => {
    expect(filterApexClasses(classes, 'Account*').map((entry) => entry.name)).toEqual([
      'AccountService',
      'AccountServiceTest',
    ]);
  });

  it('passes everything through when there is no pattern', () => {
    expect(filterApexClasses(classes, undefined)).toHaveLength(3);
  });
});

describe('toCoverageEntries', () => {
  it('sorts worst first, so what survives truncation is what to act on', () => {
    const entries = toCoverageEntries([
      { ApexClassOrTrigger: { Name: 'Good' }, NumLinesCovered: 90, NumLinesUncovered: 10 },
      { ApexClassOrTrigger: { Name: 'Bad' }, NumLinesCovered: 10, NumLinesUncovered: 90 },
    ]);

    expect(entries.map((entry) => entry.name)).toEqual(['Bad', 'Good']);
    expect(entries[0]?.percent).toBe(10);
  });

  it('reports a class with no executable lines as 100%, the way Salesforce counts it', () => {
    // Reporting 0% would send a model off writing tests for an interface.
    const [entry] = toCoverageEntries([
      { ApexClassOrTrigger: { Name: 'Marker' }, NumLinesCovered: 0, NumLinesUncovered: 0 },
    ]);

    expect(entry?.percent).toBe(100);
  });

  it('breaks a tie by name, so paging is stable', () => {
    const entries = toCoverageEntries([
      { ApexClassOrTrigger: { Name: 'Zeta' }, NumLinesCovered: 5, NumLinesUncovered: 5 },
      { ApexClassOrTrigger: { Name: 'Alpha' }, NumLinesCovered: 5, NumLinesUncovered: 5 },
    ]);

    expect(entries.map((entry) => entry.name)).toEqual(['Alpha', 'Zeta']);
  });

  it('rounds to one decimal place', () => {
    const [entry] = toCoverageEntries([
      { ApexClassOrTrigger: { Name: 'A' }, NumLinesCovered: 1, NumLinesUncovered: 2 },
    ]);

    expect(entry?.percent).toBe(33.3);
  });

  it('skips rows with no class name and treats junk counts as zero', () => {
    const entries = toCoverageEntries([
      null,
      'a row',
      { ApexClassOrTrigger: null },
      { ApexClassOrTrigger: { Name: '' } },
      { ApexClassOrTrigger: { Name: 'Real' }, NumLinesCovered: 'many', NumLinesUncovered: 4 },
    ]);

    expect(entries).toEqual([{ name: 'Real', covered: 0, uncovered: 4, percent: 0 }]);
  });

  it('returns nothing for a response that is not an array', () => {
    expect(toCoverageEntries(undefined)).toEqual([]);
  });
});
