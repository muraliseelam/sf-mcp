/**
 * The vocabularies in `types.ts`.
 *
 * These arrays are load-bearing: `truncation.reason` is part of the tool
 * contract, and a `ChangePlan`'s verbs are what a human approves. A typo in
 * either is a silent contract change, so they are asserted rather than trusted.
 */

import { describe, expect, it } from 'vitest';

import {
  CHANGE_PLAN_KINDS,
  CHANGE_VERBS,
  TRUNCATION_REASONS,
  type Envelope,
  type TruncationNote,
} from '../../src/types.js';

describe('vocabularies', () => {
  it('names every reason a response can be truncated', () => {
    expect([...TRUNCATION_REASONS]).toEqual([
      'row-cap',
      'token-budget',
      'field-cap',
      'component-cap',
    ]);
  });

  it('names every kind of change a plan can describe', () => {
    expect([...CHANGE_PLAN_KINDS]).toEqual(['deploy', 'apex-test', 'anonymous-apex', 'dml']);
  });

  it('names every effect verb a plan can itemise', () => {
    expect([...CHANGE_VERBS]).toEqual(['create', 'update', 'delete', 'execute', 'enqueue']);
  });

  it('keeps each vocabulary free of duplicates', () => {
    for (const vocabulary of [TRUNCATION_REASONS, CHANGE_PLAN_KINDS, CHANGE_VERBS]) {
      expect(new Set(vocabulary).size).toBe(vocabulary.length);
    }
  });
});

describe('the envelope shape', () => {
  it('requires a truncation field, so "nobody thought about it" is not expressible', () => {
    // `null` means nothing was withheld. A missing field would mean the builder
    // never considered the question, which is the state this type forbids.
    const clean: Envelope<{ records: never[] }> = {
      data: { records: [] },
      meta: {
        org: {
          alias: 'uat',
          username: 'sam@example.com.uat',
          instanceUrl: 'https://example.my.salesforce.com',
          isProduction: false,
          assumedProduction: false,
        },
        truncation: null,
        apiCalls: 1,
      },
    };

    expect(clean.meta.truncation).toBeNull();
  });

  it('lets withheld be "unknown" where the upstream API has no total', () => {
    // Metadata API listings have no total. Saying `unknown` beats inventing one.
    const note: TruncationNote = {
      returned: 120,
      withheld: 'unknown',
      reason: 'token-budget',
      cursor: 'abc',
      hint: 'Narrow the filter, or pass this cursor to continue.',
    };

    expect(note.withheld).toBe('unknown');
  });
});
