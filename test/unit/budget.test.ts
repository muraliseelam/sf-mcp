/**
 * The context bound. DESIGN.md §7.1, failure-table rows 6–7.
 *
 * The last test in this file is the property test §14 calls for: it is the
 * invariant the whole design rests on, so it is proven over random inputs rather
 * than asserted on three examples.
 */

import { describe, expect, it } from 'vitest';

import {
  BYTES_PER_TOKEN,
  BudgetedWriter,
  estimateTokens,
  estimateTokensFromBytes,
  estimateTokensOfJson,
  utf8Bytes,
} from '../../src/context/budget.js';
import { SfMcpError } from '../../src/errors.js';
import { finalizeEnvelope } from '../../src/tools/runtime.js';
import type { OrgSummary } from '../../src/types.js';

describe('estimation', () => {
  it('counts UTF-8 bytes, not characters', () => {
    // A naive `.length` would under-count these by a factor of three and blow
    // the budget on any org with non-ASCII data.
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('日本語')).toBe(9);
    expect(utf8Bytes('café')).toBe(5);
  });

  it('rounds tokens up, so the estimate is never optimistic', () => {
    expect(estimateTokensFromBytes(0)).toBe(0);
    expect(estimateTokensFromBytes(1)).toBe(1);
    expect(estimateTokensFromBytes(BYTES_PER_TOKEN)).toBe(1);
    expect(estimateTokensFromBytes(BYTES_PER_TOKEN + 0.1)).toBe(2);
  });

  it('estimates any JSON-serializable value', () => {
    expect(estimateTokens({ a: 1 })).toBe(estimateTokensFromBytes(utf8Bytes('{"a":1}')));
    expect(estimateTokens(null)).toBe(estimateTokensFromBytes(4));
  });

  it('throws on a circular value rather than guessing a size', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(() => estimateTokens(circular)).toThrow(TypeError);
  });
});

describe('BudgetedWriter', () => {
  it('keeps items while they fit', () => {
    const writer = new BudgetedWriter<{ id: number }>({ maxTokens: 100 });

    expect(writer.tryPush({ id: 1 })).toBe(true);
    expect(writer.tryPush({ id: 2 })).toBe(true);
    expect(writer.items).toEqual([{ id: 1 }, { id: 2 }]);
    expect(writer.returned).toBe(2);
    expect(writer.withheld).toBe(0);
  });

  it('refuses the item that would breach, and counts it as withheld', () => {
    // Budget of 3 tokens ≈ 10 bytes; `{"id":1}` is 8.
    const writer = new BudgetedWriter<{ id: number }>({ maxTokens: 3 });

    expect(writer.tryPush({ id: 1 })).toBe(true);
    expect(writer.tryPush({ id: 2 })).toBe(false);
    expect(writer.returned).toBe(1);
    expect(writer.withheld).toBe(1);
  });

  it('accounts for the separator each item after the first needs', () => {
    const item = { id: 1 };
    const itemBytes = utf8Bytes(JSON.stringify(item));
    // Room for exactly two items but not their comma.
    const writer = new BudgetedWriter<typeof item>({
      maxTokens: (itemBytes * 2) / BYTES_PER_TOKEN,
    });

    expect(writer.tryPush(item)).toBe(true);
    expect(writer.tryPush(item)).toBe(false);
  });

  it('honours reserved tokens for the envelope', () => {
    const withoutReserve = new BudgetedWriter<{ id: number }>({ maxTokens: 10 });
    const withReserve = new BudgetedWriter<{ id: number }>({ maxTokens: 10, reserveTokens: 9 });

    expect(withoutReserve.tryPush({ id: 1 })).toBe(true);
    expect(withReserve.tryPush({ id: 1 })).toBe(false);
  });

  it('reports an item that could never fit, so the caller can take the blob path', () => {
    // Row 7: a single oversized item must not look like "no results".
    const writer = new BudgetedWriter<string>({ maxTokens: 5 });
    const huge = 'x'.repeat(1_000);

    expect(writer.fitsAlone(huge)).toBe(false);
    expect(writer.tryPush(huge)).toBe(false);
    expect(writer.isEmpty).toBe(true);
  });

  it('reports an item that fits alone', () => {
    const writer = new BudgetedWriter<string>({ maxTokens: 100 });

    expect(writer.fitsAlone('small')).toBe(true);
  });

  it('tracks used and remaining tokens', () => {
    const writer = new BudgetedWriter<{ id: number }>({ maxTokens: 100 });
    writer.tryPush({ id: 1 });

    expect(writer.usedTokens).toBeGreaterThan(0);
    expect(writer.remainingTokens).toBeLessThan(100);
    expect(writer.usedTokens + writer.remainingTokens).toBeLessThanOrEqual(101);
  });

  it('accepts a known remaining total for withheld counting', () => {
    const writer = new BudgetedWriter<number>({ maxTokens: 100 });
    writer.noteWithheld(49_880);

    expect(writer.withheld).toBe(49_880);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a maxTokens of %s at construction',
    (value) => {
      expect(() => new BudgetedWriter({ maxTokens: value })).toThrow(RangeError);
    },
  );

  it('refuses a negative reserve', () => {
    expect(() => new BudgetedWriter({ maxTokens: 10, reserveTokens: -1 })).toThrow(RangeError);
  });

  it('refuses a negative withheld count', () => {
    const writer = new BudgetedWriter<number>({ maxTokens: 10 });

    expect(() => writer.noteWithheld(-1)).toThrow(RangeError);
  });
});

describe('property: a serialized page never exceeds its budget', () => {
  /**
   * This is the invariant the whole design rests on (§14), so it is checked over
   * randomised result sets and budgets rather than on chosen examples.
   */
  it('holds for 500 random result sets and budgets', () => {
    const random = seededRandom(20260907);

    for (let run = 0; run < 500; run += 1) {
      const maxTokens = 1 + Math.floor(random() * 4_000);
      const writer = new BudgetedWriter<Record<string, unknown>>({ maxTokens });

      const rows = Array.from({ length: 200 }, () => randomRow(random));
      for (const row of rows) {
        if (!writer.tryPush(row)) break;
      }

      const serialized = JSON.stringify(writer.items);
      expect(() => {
        JSON.parse(serialized);
      }).not.toThrow();
      const roundTripped = JSON.parse(serialized) as unknown[];
      expect(roundTripped).toHaveLength(writer.returned);
      expect(estimateTokensFromBytes(utf8Bytes(serialized))).toBeLessThanOrEqual(maxTokens);
    }
  });
});

/** Deterministic PRNG, so a failure is reproducible from the seed alone. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomRow(random: () => number): Record<string, unknown> {
  const row: Record<string, unknown> = { Id: `001${Math.floor(random() * 1e12).toString(36)}` };
  const fieldCount = 1 + Math.floor(random() * 8);

  for (let index = 0; index < fieldCount; index += 1) {
    const choice = random();
    const key = `Field${index}__c`;
    if (choice < 0.25) row[key] = Math.floor(random() * 1e6);
    else if (choice < 0.5) row[key] = random() < 0.5;
    else if (choice < 0.6) row[key] = null;
    // Multi-byte characters on purpose: byte accounting must survive them.
    else
      row[key] = '日本語'.repeat(Math.floor(random() * 20)) + 'x'.repeat(Math.floor(random() * 60));
  }
  return row;
}

const ORG: OrgSummary = {
  alias: 'uat',
  username: 'sam@example.com.uat',
  instanceUrl: 'https://example.my.salesforce.com',
  isProduction: false,
  assumedProduction: false,
};

describe('estimateTokensOfJson', () => {
  it('measures the text itself, not the text re-encoded as a JSON string', () => {
    // The trap: `estimateTokens` serialises its argument, so handing it a JSON
    // payload measures every `"` twice. A JSON object is roughly a tenth quotes,
    // so the two differ by enough to fire the fit-proof's drop loop on pages
    // that genuinely fitted — which is how it was found.
    const text = JSON.stringify({ alpha: 'one', beta: 'two', gamma: 'three' });

    expect(estimateTokensOfJson(text)).toBe(estimateTokensFromBytes(utf8Bytes(text)));
    expect(estimateTokens(text)).toBeGreaterThan(estimateTokensOfJson(text));
  });

  it('agrees with estimateTokens on the value that produced the text', () => {
    const value = { alpha: 'one', beta: [1, 2, 3] };

    expect(estimateTokensOfJson(JSON.stringify(value))).toBe(estimateTokens(value));
  });
});

describe('finalizeEnvelope: the fit-proof of last resort', () => {
  const wide = Array.from({ length: 40 }, (_, index) => ({
    id: `row-${index}`,
    body: 'x'.repeat(400),
  }));

  it('returns the page untouched when it already fits', () => {
    const { envelope } = finalizeEnvelope({
      items: [{ id: 'one' }],
      toData: (items) => ({ rows: items }),
      truncation: null,
      org: ORG,
      apiCalls: 1,
      maxTokens: 6_000,
    });

    expect(envelope.data).toEqual({ rows: [{ id: 'one' }] });
    expect(envelope.meta.truncation).toBeNull();
  });

  it('sheds trailing items rather than emitting an over-budget response', () => {
    const { text, envelope } = finalizeEnvelope({
      items: wide,
      toData: (items) => ({ rows: items }),
      truncation: null,
      org: ORG,
      apiCalls: 1,
      maxTokens: 1_000,
    });

    expect(estimateTokensOfJson(text)).toBeLessThanOrEqual(1_000);
    expect((envelope.data as { rows: unknown[] }).rows.length).toBeLessThan(wide.length);
  });

  it('drops the cursor when it sheds, because the cursor described the longer page', () => {
    // Keeping it would skip exactly the shed rows on the next page — silently,
    // with a `withheld` count that says everything is accounted for.
    const { envelope } = finalizeEnvelope({
      items: wide,
      toData: (items) => ({ rows: items }),
      truncation: {
        returned: wide.length,
        withheld: 100,
        reason: 'token-budget',
        cursor: 'a-cursor-for-the-longer-page',
        hint: 'pass this cursor',
      },
      org: ORG,
      apiCalls: 1,
      maxTokens: 1_000,
    });

    expect(envelope.meta.truncation?.cursor).toBeNull();
    expect(envelope.meta.truncation?.hint).toContain('cannot be continued with a cursor');
    expect(envelope.meta.truncation?.hint).toContain('Re-run the request');
  });

  it('counts every shed item once, however many rounds the loop took', () => {
    const { envelope } = finalizeEnvelope({
      items: wide,
      toData: (items) => ({ rows: items }),
      truncation: null,
      org: ORG,
      apiCalls: 1,
      maxTokens: 1_000,
    });
    const kept = (envelope.data as { rows: unknown[] }).rows.length;

    expect(envelope.meta.truncation?.withheld).toBe(wide.length - kept);
  });

  it('refuses an indivisible payload rather than answering with null', () => {
    // `data: null` plus a truncation note reads as "the org had nothing", which
    // is a wrong answer rather than a missing one.
    const act = () =>
      finalizeEnvelope({
        items: [{ body: 'x'.repeat(100_000) }],
        toData: (items) => items[0],
        droppable: false,
        truncation: null,
        org: ORG,
        apiCalls: 1,
        maxTokens: 1_000,
      });

    expect(act).toThrow(SfMcpError);
    expect(act).toThrow(/does not fit in the response budget/);
  });
});
