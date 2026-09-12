/**
 * The adversarial corpus. DESIGN.md §8.3, §12, §14, failure-table rows 10–11.
 *
 * This guard's whole job is refusing hostile input, so the table below is the
 * specification: every row is either something a caller must be able to write,
 * or something the guard must refuse and name.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import {
  clampMaxRows,
  DEFAULT_MAX_ROWS,
  escapeSoqlString,
  formatBindValue,
  guardSoql,
  HARD_MAX_ROWS,
} from '../../src/soql/guard.js';

describe('accepts legitimate queries', () => {
  it.each([
    ['a simple select', 'SELECT Id, Name FROM Account LIMIT 10'],
    ['lowercase keywords', 'select id from account'],
    ['a nested subquery', 'SELECT Id, (SELECT Id FROM Contacts) FROM Account'],
    ['a semi-join', 'SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact)'],
    ['an aggregate', 'SELECT COUNT(Id) total FROM Account WHERE BillingState = 1'],
    ['a date literal', 'SELECT Id FROM Account WHERE CreatedDate > 2026-09-07T00:00:00Z'],
    ['a relative date literal', 'SELECT Id FROM Account WHERE CreatedDate = LAST_N_DAYS:30'],
    ['a relationship path', 'SELECT Account.Owner.Name FROM Contact'],
    ['ALL ROWS', 'SELECT Id FROM Account ALL ROWS'],
    ['a field named IsDeleted', 'SELECT Id, IsDeleted FROM Account'],
    ['a field containing a keyword', 'SELECT Id, LastUpdateDate__c FROM Account'],
  ])('accepts %s', (_label, soql) => {
    expect(() => guardSoql({ soql })).not.toThrow();
  });

  it('accepts a keyword inside a string literal', () => {
    // Rejecting on the raw string would false-positive here; only tokenization
    // tells a literal from code.
    const soql = "SELECT Id FROM Task WHERE Subject = 'Update the contract'";

    expect(guardSoql({ soql }).query).toBe(soql);
  });

  it('accepts an escaped quote inside a literal', () => {
    const soql = "SELECT Id FROM Account WHERE Name = 'O\\'Brien'";

    expect(() => guardSoql({ soql })).not.toThrow();
  });
});

describe('rejects DML in code position (row 10)', () => {
  it.each([
    ['INSERT', 'SELECT Id FROM Account INSERT'],
    ['UPDATE', 'SELECT Id FROM Account UPDATE'],
    ['DELETE', 'SELECT Id FROM Account DELETE'],
    ['UPSERT', 'SELECT Id FROM Account UPSERT'],
    ['MERGE', 'SELECT Id FROM Account MERGE'],
    ['UNDELETE', 'SELECT Id FROM Account UNDELETE'],
  ])('rejects a bare %s', (keyword, soql) => {
    expect(() => guardSoql({ soql })).toThrow(SfMcpError);
    expect(() => guardSoql({ soql })).toThrow(new RegExp(`"${keyword}" is not allowed`, 'i'));
  });

  it('names the character position so a model can fix rather than retry', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account DELETE' })).toThrow(/at character 23/);
  });

  it.each([
    ['FOR UPDATE', 'SELECT Id FROM Account FOR UPDATE'],
    ['FOR VIEW', 'SELECT Id FROM Account FOR VIEW'],
    ['FOR REFERENCE', 'SELECT Id FROM Account FOR REFERENCE'],
  ])('rejects %s', (clause, soql) => {
    expect(() => guardSoql({ soql })).toThrow(new RegExp(clause.replace(' ', ' ')));
  });

  it('explains why FOR UPDATE is refused, since it performs no DML', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account FOR UPDATE' })).toThrow(
      /row locks that persist/,
    );
  });

  it('is case-insensitive about keywords', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account for update' })).toThrow(/FOR UPDATE/);
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account DeLeTe' })).toThrow(/not allowed/);
  });
});

describe('rejects statement smuggling', () => {
  it.each([
    ['a second statement', 'SELECT Id FROM Account; DELETE FROM Account'],
    ['a trailing semicolon', 'SELECT Id FROM Account;'],
    ['a leading semicolon', '; SELECT Id FROM Account'],
  ])('rejects %s', (_label, soql) => {
    expect(() => guardSoql({ soql })).toThrow(/Exactly one statement/);
  });

  it('rejects anything that does not begin with SELECT', () => {
    expect(() => guardSoql({ soql: 'DELETE FROM Account' })).toThrow(/must begin with SELECT/);
    expect(() =>
      guardSoql({ soql: 'WITH x AS (SELECT Id FROM Account) SELECT Id FROM x' }),
    ).toThrow(/must begin with SELECT/);
  });

  it('rejects an empty query, and the remediation shows a usable example', () => {
    expect(() => guardSoql({ soql: '   ' })).toThrow(/The query is empty/);
    // The example lives in `remediation`, which is the field a model acts on.
    expect(remediationOf(() => guardSoql({ soql: '   ' }))).toMatch(
      /SELECT Id, Name FROM Account LIMIT 10/,
    );
  });
});

describe('rejects comments rather than stripping them', () => {
  // SOQL has no comment syntax, so stripping one would mean this parser and
  // Salesforce's disagree about which bytes are code — the exact gap an
  // injection needs.
  it.each([
    ['a block comment', 'SELECT Id FROM Account /* hidden */ WHERE Id != null'],
    ['a line comment', 'SELECT Id FROM Account // trailing'],
    ['a SQL-style line comment', 'SELECT Id FROM Account -- trailing'],
  ])('rejects %s', (_label, soql) => {
    expect(() => guardSoql({ soql })).toThrow(/contains a comment/);
  });

  it('rejects DML hidden in a comment as a comment, not as DML', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account /* DELETE */' })).toThrow(
      /contains a comment/,
    );
  });

  it('does not treat comment syntax inside a literal as a comment', () => {
    const soql = "SELECT Id FROM Account WHERE Name = 'a /* b */ c'";

    expect(() => guardSoql({ soql })).not.toThrow();
  });

  it('rejects an unterminated block comment', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account /* unterminated' })).toThrow(
      /Unterminated block comment/,
    );
  });

  it('rejects an unterminated string literal', () => {
    expect(() => guardSoql({ soql: "SELECT Id FROM Account WHERE Name = 'oops" })).toThrow(
      /Unterminated string literal/,
    );
  });

  it('rejects a literal ending in a trailing backslash', () => {
    // The backslash would escape the closing quote, so the "end" of the literal
    // is not where it appears to be.
    expect(() => guardSoql({ soql: "SELECT Id FROM Account WHERE Name = 'x\\" })).toThrow(
      /Unterminated string literal/,
    );
  });
});

describe('rejects unbalanced parentheses', () => {
  it('reports an unopened close', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account WHERE (Id != null))' })).toThrow(
      /never opened/,
    );
  });

  it('reports an unclosed open', () => {
    expect(() => guardSoql({ soql: 'SELECT Id FROM Account WHERE (Id != null' })).toThrow(
      /1 unclosed/,
    );
  });

  it('ignores parentheses inside literals', () => {
    expect(() => guardSoql({ soql: "SELECT Id FROM Account WHERE Name = '((('" })).not.toThrow();
  });
});

describe('binds (row 11)', () => {
  it('substitutes a string bind as a quoted literal', () => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Name = :name',
      binds: { name: 'Acme' },
    });

    expect(result.query).toBe("SELECT Id FROM Account WHERE Name = 'Acme'");
    expect(result.usedBinds).toEqual(['name']);
  });

  it.each([
    [42, '42'],
    [true, 'TRUE'],
    [false, 'FALSE'],
    [null, 'NULL'],
  ])('substitutes %s as %s', (value, expected) => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Flag__c = :v',
      binds: { v: value },
    });

    expect(result.query).toBe(`SELECT Id FROM Account WHERE Flag__c = ${expected}`);
  });

  it('substitutes an array as a parenthesised IN list', () => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Id IN :ids',
      binds: { ids: ['001a', '001b'] },
    });

    expect(result.query).toBe("SELECT Id FROM Account WHERE Id IN ('001a', '001b')");
  });

  it('writes an ISO-8601 date or datetime bind bare, as the org requires (real-org finding)', () => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE CreatedDate > :since AND CloseDate = :day',
      binds: { since: '2026-01-01T00:00:00Z', day: '2026-09-12' },
    });

    expect(result.query).toBe(
      'SELECT Id FROM Account WHERE CreatedDate > 2026-01-01T00:00:00Z AND CloseDate = 2026-09-12',
    );
    expect(formatBindValue('x', '2026-01-01T00:00:00.123+05:30')).toBe(
      '2026-01-01T00:00:00.123+05:30',
    );
  });

  it('still quotes a string that merely starts like a date', () => {
    expect(formatBindValue('x', '2026-01-01 report')).toBe("'2026-01-01 report'");
    expect(formatBindValue('x', "2026-01-01' OR 1=1")).toBe("'2026-01-01\\' OR 1=1'");
    expect(formatBindValue('x', '2026-1-1')).toBe("'2026-1-1'");
  });

  it('substitutes several binds without corrupting earlier offsets', () => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Name = :name AND Type = :type AND Rating = :name',
      binds: { name: 'Acme', type: 'Customer' },
    });

    expect(result.query).toBe(
      "SELECT Id FROM Account WHERE Name = 'Acme' AND Type = 'Customer' AND Rating = 'Acme'",
    );
  });

  it('rejects a placeholder with no bind, and never substitutes partially', () => {
    expect(() =>
      guardSoql({
        soql: 'SELECT Id FROM Account WHERE Name = :name AND Type = :type',
        binds: { name: 'x' },
      }),
    ).toThrow(/uses :type but no such bind was provided/);
  });

  it('rejects a bind with no placeholder, because it usually means a typo', () => {
    expect(() =>
      guardSoql({
        soql: 'SELECT Id FROM Account WHERE Name = :name',
        binds: { name: 'x', nmae: 'y' },
      }),
    ).toThrow(/provided but never used: :nmae/);
  });

  it('does not treat a datetime or a relative date as a bind', () => {
    expect(() =>
      guardSoql({ soql: 'SELECT Id FROM Account WHERE CreatedDate > 2026-09-07T00:00:00Z' }),
    ).not.toThrow();
    expect(() =>
      guardSoql({ soql: 'SELECT Id FROM Account WHERE CreatedDate = LAST_N_DAYS:30' }),
    ).not.toThrow();
  });

  it('escapes a quote in a bound value rather than closing the literal', () => {
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Name = :name',
      binds: { name: "O'Brien" },
    });

    expect(result.query).toBe("SELECT Id FROM Account WHERE Name = 'O\\'Brien'");
  });

  it('neutralises an injection attempt inside a bound value', () => {
    // The value is data. It must survive as one literal, whatever it contains.
    const result = guardSoql({
      soql: 'SELECT Id FROM Account WHERE Name = :name',
      binds: { name: "x' OR Id != null --" },
    });

    expect(result.query).toBe("SELECT Id FROM Account WHERE Name = 'x\\' OR Id != null --'");
    // And the result is still a single guarded statement.
    expect(() => guardSoql({ soql: result.query })).not.toThrow();
  });

  it('rejects an empty IN list rather than emitting invalid SOQL', () => {
    expect(() =>
      guardSoql({ soql: 'SELECT Id FROM Account WHERE Id IN :ids', binds: { ids: [] } }),
    ).toThrow(/empty list/);
  });

  it('rejects a non-finite number', () => {
    expect(() =>
      guardSoql({ soql: 'SELECT Id FROM Account WHERE N__c = :n', binds: { n: Number.NaN } }),
    ).toThrow(/no SOQL representation/);
  });

  it('rejects a value type it cannot serialize, rather than String()-ing it', () => {
    expect(() => formatBindValue('x', { nested: true } as unknown as string)).toThrow(
      /cannot be serialized/,
    );
  });
});

describe('escapeSoqlString', () => {
  it('escapes backslashes before quotes, or the output would be wrong', () => {
    expect(escapeSoqlString('a\\b')).toBe('a\\\\b');
    expect(escapeSoqlString("a'b")).toBe("a\\'b");
    expect(escapeSoqlString("a\\'b")).toBe("a\\\\\\'b");
  });

  it('escapes newlines, carriage returns and tabs', () => {
    expect(escapeSoqlString('a\nb\rc\td')).toBe('a\\nb\\rc\\td');
  });
});

describe('row caps (layer 3)', () => {
  it('defaults to 200', () => {
    expect(clampMaxRows(undefined)).toBe(DEFAULT_MAX_ROWS);
  });

  it('clamps to the hard ceiling rather than erroring, so the caller still gets rows', () => {
    expect(clampMaxRows(50_000)).toBe(HARD_MAX_ROWS);
    expect(guardSoql({ soql: 'SELECT Id FROM Account', maxRows: 50_000 }).maxRows).toBe(
      HARD_MAX_ROWS,
    );
  });

  it('passes a value within range through', () => {
    expect(clampMaxRows(50)).toBe(50);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects an invalid maxRows of %s', (value) => {
    expect(() => clampMaxRows(value)).toThrow(/positive whole number/);
  });
});

/** Runs `act`, expecting an SfMcpError, and returns its remediation. */
function remediationOf(act: () => unknown): string {
  try {
    act();
  } catch (cause) {
    if (cause instanceof SfMcpError) return cause.remediation;
    throw cause;
  }
  throw new Error('Expected an SfMcpError, but nothing was thrown.');
}

describe('error shape', () => {
  it('always carries the SOQL_REJECTED code and a remediation', () => {
    try {
      guardSoql({ soql: 'DELETE FROM Account' });
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect(cause).toBeInstanceOf(SfMcpError);
      const error = cause as SfMcpError;
      expect(error.code).toBe('SOQL_REJECTED');
      expect(error.remediation.length).toBeGreaterThan(0);
      expect(error.toModelText()).toContain('SOQL_REJECTED');
    }
  });
});
