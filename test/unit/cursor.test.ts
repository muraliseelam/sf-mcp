/**
 * Cursors. DESIGN.md §7.2, failure-table rows 8–9.
 *
 * Row 8 — a cursor from one org resumed against another — is marked critical in
 * the design, so it gets the most attention here: paging production using a
 * sandbox's position is a correctness failure that would look like a working
 * result.
 */

import { describe, expect, it } from 'vitest';

import {
  CURSOR_MAX_AGE_MS,
  CURSOR_VERSION,
  canonicalJson,
  issueCursor,
  orgFingerprint,
  paramsHash,
  parseCursor,
} from '../../src/context/cursor.js';
import { SfMcpError } from '../../src/errors.js';

const NOW = Date.parse('2026-09-07T09:00:00.000Z');
const ORG_A = '00D000000000001AAA';
const ORG_B = '00D000000000002AAA';
const PARAMS = { soql: 'SELECT Id FROM Account', maxRows: 200 };

function issue(overrides: { orgId18?: string; params?: unknown; issuedAt?: number } = {}): string {
  return issueCursor({
    kind: 'soql',
    orgId18: overrides.orgId18 ?? ORG_A,
    state: {
      nextRecordsUrl: '/services/data/v62.0/query/01g123-500',
      skipInBatch: 120,
      returnedSoFar: 120,
      totalSize: 50_000,
    },
    params: overrides.params ?? PARAMS,
    issuedAt: overrides.issuedAt ?? NOW,
  });
}

describe('round trip', () => {
  it('returns the state it was issued with', () => {
    const state = parseCursor({
      cursor: issue(),
      expectedKind: 'soql',
      orgId18: ORG_A,
      params: PARAMS,
      now: NOW + 1_000,
    });

    expect(state).toEqual({
      nextRecordsUrl: '/services/data/v62.0/query/01g123-500',
      skipInBatch: 120,
      returnedSoFar: 120,
      totalSize: 50_000,
    });
  });

  it('is opaque base64url, carrying no credentials', () => {
    const cursor = issue();

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    expect(decoded).not.toContain(ORG_A);
    expect(JSON.parse(decoded)).toMatchObject({ v: CURSOR_VERSION, k: 'soql' });
  });

  it('is stateless: the same inputs produce the same cursor', () => {
    expect(issue()).toBe(issue());
  });

  it('accepts key order differences in the parameters', () => {
    // A client that reorders its own JSON must not invalidate its cursor.
    const cursor = issue({ params: { soql: 'SELECT Id FROM Account', maxRows: 200 } });

    expect(() =>
      parseCursor({
        cursor,
        expectedKind: 'soql',
        orgId18: ORG_A,
        params: { maxRows: 200, soql: 'SELECT Id FROM Account' },
        now: NOW,
      }),
    ).not.toThrow();
  });
});

describe('org binding (row 8, critical)', () => {
  it('refuses a cursor issued against a different org', () => {
    expect(() =>
      parseCursor({
        cursor: issue({ orgId18: ORG_A }),
        expectedKind: 'soql',
        orgId18: ORG_B,
        params: PARAMS,
        now: NOW,
      }),
    ).toThrow(SfMcpError);

    try {
      parseCursor({
        cursor: issue({ orgId18: ORG_A }),
        expectedKind: 'soql',
        orgId18: ORG_B,
        params: PARAMS,
        now: NOW,
      });
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect((cause as SfMcpError).code).toBe('CURSOR_ORG_MISMATCH');
    }
  });

  it('reports the org mismatch even when the cursor is also stale', () => {
    // Order matters: a staleness error here would send the caller round a loop
    // that can never succeed, and would hide a cross-org attempt.
    const stale = issue({ orgId18: ORG_A, issuedAt: NOW - CURSOR_MAX_AGE_MS - 1 });

    try {
      parseCursor({
        cursor: stale,
        expectedKind: 'soql',
        orgId18: ORG_B,
        params: PARAMS,
        now: NOW,
      });
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect((cause as SfMcpError).code).toBe('CURSOR_ORG_MISMATCH');
    }
  });

  it('fingerprints an org without revealing it', () => {
    const fingerprint = orgFingerprint(ORG_A);

    expect(fingerprint).toHaveLength(16);
    expect(fingerprint).not.toContain(ORG_A);
    expect(orgFingerprint(ORG_A)).toBe(fingerprint);
    expect(orgFingerprint(ORG_B)).not.toBe(fingerprint);
  });
});

describe('invalidation (row 9)', () => {
  function expectInvalid(act: () => unknown, matcher: RegExp): void {
    try {
      act();
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect((cause as SfMcpError).code).toBe('CURSOR_INVALID');
      expect((cause as SfMcpError).message).toMatch(matcher);
      expect((cause as SfMcpError).remediation).toMatch(/Re-run the original query/);
    }
  }

  it('refuses a cursor older than the maximum age', () => {
    expectInvalid(
      () =>
        parseCursor({
          cursor: issue({ issuedAt: NOW - CURSOR_MAX_AGE_MS - 1 }),
          expectedKind: 'soql',
          orgId18: ORG_A,
          params: PARAMS,
          now: NOW,
        }),
      /minutes old/,
    );
  });

  it('accepts a cursor at exactly the age limit', () => {
    expect(() =>
      parseCursor({
        cursor: issue({ issuedAt: NOW - CURSOR_MAX_AGE_MS }),
        expectedKind: 'soql',
        orgId18: ORG_A,
        params: PARAMS,
        now: NOW,
      }),
    ).not.toThrow();
  });

  it('refuses a cursor dated in the future, rather than trusting the clock', () => {
    expectInvalid(
      () =>
        parseCursor({
          cursor: issue({ issuedAt: NOW + 60_000 }),
          expectedKind: 'soql',
          orgId18: ORG_A,
          params: PARAMS,
          now: NOW,
        }),
      /dated in the future/,
    );
  });

  it('refuses a cursor whose parameters changed', () => {
    expectInvalid(
      () =>
        parseCursor({
          cursor: issue(),
          expectedKind: 'soql',
          orgId18: ORG_A,
          params: { ...PARAMS, soql: 'SELECT Id, Name FROM Account' },
          now: NOW,
        }),
      /arguments changed/,
    );
  });

  it('refuses a cursor passed to the wrong kind of tool', () => {
    expectInvalid(
      () =>
        parseCursor({
          cursor: issue(),
          expectedKind: 'metadata',
          orgId18: ORG_A,
          params: PARAMS,
          now: NOW,
        }),
      /continues a "soql" listing/,
    );
  });

  it('refuses a cursor from another version of the server', () => {
    const foreign = Buffer.from(
      JSON.stringify({
        v: 99,
        k: 'soql',
        o: orgFingerprint(ORG_A),
        s: {},
        h: paramsHash(PARAMS),
        t: NOW,
      }),
      'utf8',
    ).toString('base64url');

    expectInvalid(
      () =>
        parseCursor({
          cursor: foreign,
          expectedKind: 'soql',
          orgId18: ORG_A,
          params: PARAMS,
          now: NOW,
        }),
      /different version of sf-mcp/,
    );
  });

  it.each([
    ['not base64url', 'not a cursor!!'],
    ['base64url of non-JSON', Buffer.from('hello', 'utf8').toString('base64url')],
    ['JSON missing fields', Buffer.from('{"v":1}', 'utf8').toString('base64url')],
    ['an empty string', ''],
  ])('refuses a malformed cursor (%s)', (_label, cursor) => {
    expect(() =>
      parseCursor({ cursor, expectedKind: 'soql', orgId18: ORG_A, params: PARAMS, now: NOW }),
    ).toThrow(SfMcpError);
  });
});

describe('canonicalJson', () => {
  it('sorts object keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('preserves array order, because array order is meaningful', () => {
    expect(canonicalJson({ xs: [3, 1, 2] })).toBe('{"xs":[3,1,2]}');
  });

  it('treats an absent key and an undefined key as the same parameters', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(paramsHash({ a: 1, b: undefined })).toBe(paramsHash({ a: 1 }));
  });

  it('handles primitives and null at the top level', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(7)).toBe('7');
    expect(canonicalJson('x')).toBe('"x"');
  });
});
