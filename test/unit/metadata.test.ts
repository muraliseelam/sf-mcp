/**
 * Metadata listing, filtering and the O(n) diff. DESIGN.md §7.5, §9.2, row 21.
 *
 * `diffPresence` is the function the "never O(n²) over components" rule is
 * about, and `filterComponents` carries the fallback rule that decides whether a
 * component with no modification date survives a `modifiedSince` filter. Both
 * were only reached through the tools; they are the kind of pure logic that
 * deserves its own test, because a wrong answer here reads as a fact about the
 * org rather than as an error.
 */

import { describe, expect, it } from 'vitest';

import {
  LIST_METADATA_BATCH_SIZE,
  batchTypes,
  compileNameMatcher,
  diffPresence,
  filterComponents,
  keyOf,
  parseTimestamp,
  toComponentSummaries,
  toComponentSummary,
  type ComponentSummary,
} from '../../src/salesforce/metadata.js';
import type { FileProperties } from '../../src/salesforce/orgProvider.js';
import { hugeListing } from '../fixtures/orgFixtures.js';

function component(
  fullName: string,
  lastModifiedDate?: string,
  type = 'ApexClass',
): ComponentSummary {
  return { type, fullName, ...(lastModifiedDate === undefined ? {} : { lastModifiedDate }) };
}

describe('toComponentSummary', () => {
  it('drops a row with no fullName rather than naming it "unknown"', () => {
    // A component we cannot name is one a model cannot retrieve, and a row that
    // says "unknown" invites it to try.
    expect(toComponentSummary({ type: 'ApexClass' })).toBeNull();
    expect(toComponentSummary({ type: 'ApexClass', fullName: '' })).toBeNull();
  });

  it('drops a row with no type', () => {
    expect(toComponentSummary({ fullName: 'AccountService' })).toBeNull();
    expect(toComponentSummary({ type: '', fullName: 'A' })).toBeNull();
  });

  it('drops anything that is not an object', () => {
    expect(toComponentSummary(null)).toBeNull();
    expect(toComponentSummary('ApexClass')).toBeNull();
    expect(toComponentSummary(42)).toBeNull();
  });

  it('keeps the optional fields only when the org actually sent them', () => {
    expect(toComponentSummary({ type: 'ApexClass', fullName: 'A' })).toEqual({
      type: 'ApexClass',
      fullName: 'A',
    });
    expect(
      toComponentSummary({
        type: 'ApexClass',
        fullName: 'A',
        lastModifiedDate: '2026-01-01T00:00:00.000Z',
        lastModifiedByName: 'Sam',
        namespacePrefix: 'acme',
      }),
    ).toEqual({
      type: 'ApexClass',
      fullName: 'A',
      lastModifiedDate: '2026-01-01T00:00:00.000Z',
      lastModifiedBy: 'Sam',
      namespacePrefix: 'acme',
    });
  });

  it('drops an empty namespace prefix, which every unmanaged component has', () => {
    expect(toComponentSummary({ type: 'ApexClass', fullName: 'A', namespacePrefix: '' })).toEqual({
      type: 'ApexClass',
      fullName: 'A',
    });
  });
});

describe('toComponentSummaries', () => {
  it('sorts by fullName, because the Metadata API promises no order', () => {
    // An unordered listing behind a cursor returns some components twice and
    // others never.
    const summaries = toComponentSummaries([
      { type: 'ApexClass', fullName: 'Zeta' },
      { type: 'ApexClass', fullName: 'Alpha' },
      { type: 'ApexClass', fullName: 'Mid' },
    ]);

    expect(summaries.map((entry) => entry.fullName)).toEqual(['Alpha', 'Mid', 'Zeta']);
  });

  it('skips unusable rows and keeps the rest', () => {
    const summaries = toComponentSummaries([
      null,
      { type: 'ApexClass', fullName: 'Good' },
      { fullName: 'NoType' },
    ] as unknown as FileProperties[]);

    expect(summaries).toHaveLength(1);
  });

  it('returns nothing for a response that is not an array', () => {
    expect(toComponentSummaries(undefined)).toEqual([]);
    expect(toComponentSummaries({} as unknown as FileProperties[])).toEqual([]);
  });
});

describe('compileNameMatcher', () => {
  it('matches everything when there is no pattern', () => {
    expect(compileNameMatcher(undefined)('anything')).toBe(true);
    expect(compileNameMatcher('   ')('anything')).toBe(true);
  });

  it('treats a plain pattern as a case-insensitive substring', () => {
    const matches = compileNameMatcher('service');

    expect(matches('AccountServiceImpl')).toBe(true);
    expect(matches('AccountController')).toBe(false);
  });

  it('treats a pattern with * or ? as an anchored glob', () => {
    expect(compileNameMatcher('Account*')('AccountService')).toBe(true);
    expect(compileNameMatcher('Account*')('MyAccountService')).toBe(false);
    expect(compileNameMatcher('Account?')('AccountX')).toBe(true);
  });
});

describe('filterComponents', () => {
  const components = [
    component('Alpha', '2026-01-01T00:00:00.000Z'),
    component('Beta', '2026-06-01T00:00:00.000Z'),
    component('Gamma'),
  ];

  it('keeps a component with no modification date under a modifiedSince filter', () => {
    // The fallback rule, and it is the conservative one: "this component has not
    // changed" is a claim, and a missing date is not evidence for it.
    const kept = filterComponents(components, { modifiedSince: '2026-03-01T00:00:00.000Z' });

    expect(kept.map((entry) => entry.fullName)).toEqual(['Beta', 'Gamma']);
  });

  it('is strictly after, not on or after', () => {
    const kept = filterComponents(components, { modifiedSince: '2026-06-01T00:00:00.000Z' });

    expect(kept.map((entry) => entry.fullName)).toEqual(['Gamma']);
  });

  it('ignores an unparseable modifiedSince rather than dropping everything', () => {
    const kept = filterComponents(components, { modifiedSince: 'last tuesday' });

    expect(kept).toHaveLength(3);
  });

  it('applies the name pattern and the date filter together', () => {
    const kept = filterComponents(components, {
      namePattern: 'a',
      modifiedSince: '2026-03-01T00:00:00.000Z',
    });

    expect(kept.map((entry) => entry.fullName)).toEqual(['Beta', 'Gamma']);
  });
});

describe('diffPresence', () => {
  it('classifies source-only, target-only, different and identical', () => {
    const diff = diffPresence(
      [
        component('OnlyHere'),
        component('Both', '2026-01-01T00:00:00.000Z'),
        component('Changed', '2026-01-01T00:00:00.000Z'),
      ],
      [
        component('OnlyThere'),
        component('Both', '2026-01-01T00:00:00.000Z'),
        component('Changed', '2026-02-02T00:00:00.000Z'),
      ],
    );

    expect(diff.identicalCount).toBe(1);
    expect(diff.sourceCount).toBe(3);
    expect(diff.targetCount).toBe(3);
    expect(diff.differences.map((entry) => [entry.fullName, entry.status])).toEqual([
      ['Changed', 'different'],
      ['OnlyHere', 'source-only'],
      ['OnlyThere', 'target-only'],
    ]);
  });

  it('carries both dates on a difference, so a reader can see which is newer', () => {
    const [difference] = diffPresence(
      [component('A', '2026-01-01T00:00:00.000Z')],
      [component('A', '2026-02-02T00:00:00.000Z')],
    ).differences;

    expect(difference).toMatchObject({
      sourceLastModified: '2026-01-01T00:00:00.000Z',
      targetLastModified: '2026-02-02T00:00:00.000Z',
    });
  });

  it('omits a date it does not have rather than emitting undefined', () => {
    const [difference] = diffPresence([component('A')], []).differences;

    expect(difference).toEqual({ type: 'ApexClass', fullName: 'A', status: 'source-only' });
  });

  it('treats two components of different types with one name as distinct', () => {
    const diff = diffPresence(
      [component('Account', undefined, 'ApexClass')],
      [component('Account', undefined, 'CustomObject')],
    );

    expect(diff.differences).toHaveLength(2);
    expect(diff.identicalCount).toBe(0);
  });

  it('sorts differences, so a cursor walking them is stable', () => {
    const diff = diffPresence([component('Zeta'), component('Alpha'), component('Mid')], []);

    expect(diff.differences.map((entry) => entry.fullName)).toEqual(['Alpha', 'Mid', 'Zeta']);
  });

  it('is O(n) over 10,000 × 10,000 components, not O(n²)', () => {
    // Not a benchmark — a shape check. A quadratic implementation of this over
    // 10,000 components is 100,000,000 comparisons and would not finish here.
    const source = toComponentSummaries(hugeListing('ApexClass', 10_000));
    const target = toComponentSummaries(hugeListing('ApexClass', 10_000).slice(0, 9_990));

    const diff = diffPresence(source, target);

    expect(diff.sourceCount).toBe(10_000);
    expect(diff.targetCount).toBe(9_990);
    expect(diff.differences).toHaveLength(10);
    expect(diff.identicalCount).toBe(9_990);
  });

  it('handles two empty orgs without inventing a difference', () => {
    expect(diffPresence([], [])).toEqual({
      differences: [],
      identicalCount: 0,
      sourceCount: 0,
      targetCount: 0,
    });
  });
});

describe('keyOf', () => {
  it('joins type and name, which is what makes the diff a map lookup', () => {
    expect(keyOf({ type: 'ApexClass', fullName: 'AccountService' })).toBe(
      'ApexClass:AccountService',
    );
  });
});

describe('parseTimestamp', () => {
  it('returns null for anything unparseable instead of throwing', () => {
    // A malformed date in one of 10,000 rows must not fail the whole listing.
    expect(parseTimestamp('not a date')).toBeNull();
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp(undefined)).toBeNull();
  });

  it('parses an ISO timestamp', () => {
    expect(parseTimestamp('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
  });
});

describe('batchTypes', () => {
  it('splits into the Metadata API maximum of three queries per call', () => {
    expect(batchTypes(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toEqual([
      ['a', 'b', 'c'],
      ['d', 'e', 'f'],
      ['g'],
    ]);
    expect(LIST_METADATA_BATCH_SIZE).toBe(3);
  });

  it('produces no batches for no types', () => {
    expect(batchTypes([])).toEqual([]);
  });
});
