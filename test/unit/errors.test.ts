/**
 * The error contract. DESIGN.md §4.1.
 *
 * `remediation` is part of the API surface: it reaches a model inside the tool
 * result and is what turns "it failed" into "run this command". These tests hold
 * it to that standard rather than checking it merely exists.
 */

import { describe, expect, it } from 'vitest';

import {
  classifyOrgError,
  describeCause,
  isSfMcpError,
  orgErrorCode,
  SF_MCP_ERROR_CODES,
  SfMcpError,
  upstreamError,
} from '../../src/errors.js';

describe('SfMcpError', () => {
  it('is a real Error carrying its code, message and remediation', () => {
    const error = new SfMcpError('SOQL_REJECTED', 'because reasons', 'do this instead');

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SfMcpError');
    expect(error.code).toBe('SOQL_REJECTED');
    expect(error.remediation).toBe('do this instead');
  });

  it('renders the text a client shows the model', () => {
    const error = new SfMcpError('ORG_NOT_FOUND', 'no such org', 'sf org login web');

    expect(error.toModelText()).toBe('ORG_NOT_FOUND: no such org\nRemediation: sf org login web');
  });

  it('keeps the original cause for debugging without leaking it to the model', () => {
    const cause = new Error('socket hang up');
    const error = new SfMcpError('UPSTREAM_ERROR', 'call failed', 'retry', cause);

    expect(error.cause).toBe(cause);
    expect(error.toModelText()).not.toContain('socket hang up');
  });
});

describe('the code enum', () => {
  it('is closed and unique — telemetry records these and only these', () => {
    expect(new Set(SF_MCP_ERROR_CODES).size).toBe(SF_MCP_ERROR_CODES.length);
  });

  it('contains every code the design documents', () => {
    expect([...SF_MCP_ERROR_CODES].sort()).toEqual(
      [
        'API_LIMIT_EXHAUSTED',
        'CONFIRMATION_EXPIRED',
        'CONFIRMATION_MISMATCH',
        'CONFIRMATION_REQUIRED',
        'CURSOR_INVALID',
        'CURSOR_ORG_MISMATCH',
        'METADATA_UNPARSEABLE',
        'NO_ORGS_AUTHENTICATED',
        'ORG_NOT_FOUND',
        'PRODUCTION_WRITE_NOT_ALLOWED',
        'SOQL_REJECTED',
        'UPSTREAM_ERROR',
        'WRITE_NOT_ALLOWED',
        ...BEYOND_DESIGN_4_1,
      ].sort(),
    );
  });

  /**
   * Four codes the read tools need that §4.1's enum does not list.
   *
   * They are kept in a named group rather than merged into the list above so
   * that the gap between the design and the implementation stays visible: each
   * one exists because a behaviour the design *requires* had no code to report
   * itself with.
   *
   *  - `RESULT_TOO_LARGE` — §11 row 20 mandates refusing rather than truncating.
   *  - `PATH_OUTSIDE_PROJECT` — §16 Q5 confines paths to `--project-dir`.
   *  - `INVALID_ARGUMENT` — semantic validation a Zod schema cannot express.
   *  - `NOT_FOUND` — the org answered and does not have the named thing, which
   *    has a different fix from `ORG_NOT_FOUND`.
   */
  const BEYOND_DESIGN_4_1 = [
    'RESULT_TOO_LARGE',
    'PATH_OUTSIDE_PROJECT',
    'INVALID_ARGUMENT',
    'NOT_FOUND',
  ] as const;

  it('keeps the additions beyond the design enum small and justified', () => {
    // A guard against the enum quietly becoming a dumping ground: every code
    // here has a documented reason in errors.ts, and adding a fifth should be a
    // decision someone makes on purpose.
    expect(BEYOND_DESIGN_4_1).toHaveLength(4);
    for (const code of BEYOND_DESIGN_4_1) {
      expect(SF_MCP_ERROR_CODES).toContain(code);
    }
  });
});

describe('isSfMcpError', () => {
  it('distinguishes our errors from everything else', () => {
    expect(isSfMcpError(new SfMcpError('CURSOR_INVALID', 'm', 'r'))).toBe(true);
    expect(isSfMcpError(new Error('plain'))).toBe(false);
    expect(isSfMcpError('a string')).toBe(false);
    expect(isSfMcpError(null)).toBe(false);
    expect(isSfMcpError(undefined)).toBe(false);
  });
});

describe('upstreamError', () => {
  it('names the operation and carries the remediation', () => {
    const error = upstreamError('Connecting to org "uat"', new Error('401'), 'sf org login web');

    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.message).toBe('Connecting to org "uat" failed: 401');
    expect(error.remediation).toBe('sf org login web');
  });
});

describe('describeCause', () => {
  it('never produces [object Object], which tells a model nothing', () => {
    expect(describeCause({ errorCode: 'INVALID_SESSION_ID' })).toBe(
      '{"errorCode":"INVALID_SESSION_ID"}',
    );
    expect(describeCause({})).not.toContain('[object Object]');
  });

  it.each([
    [new Error('boom'), 'boom'],
    ['a string', 'a string'],
    [404, '404'],
    [true, 'true'],
    [null, 'null'],
    [undefined, 'undefined'],
  ])('describes %s', (cause, expected) => {
    expect(describeCause(cause)).toBe(expected);
  });

  it('describes a value it cannot serialize without masking the original failure', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(describeCause(circular)).toBe('an object that could not be serialised');
  });

  it('describes an exotic type by name rather than coercing it', () => {
    expect(describeCause(Symbol('x'))).toBe('a value of type symbol');
    expect(describeCause(() => undefined)).toBe('a value of type function');
  });
});

describe('classifyOrgError', () => {
  function orgError(errorCode: string, message: string): Error {
    return Object.assign(new Error(message), { errorCode, name: errorCode });
  }

  it("reads the code jsforce puts on the error, or its name, or the org's own wording", () => {
    expect(orgErrorCode(orgError('INVALID_FIELD', "No such column 'X'"))).toBe('INVALID_FIELD');
    expect(orgErrorCode(Object.assign(new Error('x'), { name: 'MALFORMED_ID' }))).toBe(
      'MALFORMED_ID',
    );
    expect(orgErrorCode(new Error('The requested resource does not exist'))).toBe('NOT_FOUND');
    expect(orgErrorCode(new Error("sObject type 'Foo__c' is not supported."))).toBe('INVALID_TYPE');
    expect(orgErrorCode(new Error('Invalid ID or name: NoSuchTestClass'))).toBe('INVALID_INPUT');
    // A SOAP fault code keeps its namespace prefix on the way through jsforce.
    expect(
      orgErrorCode(Object.assign(new Error('malformed id'), { errorCode: 'sf:MALFORMED_ID' })),
    ).toBe('MALFORMED_ID');
    // The Metadata API path: code as a message prefix, nothing on the error itself.
    expect(orgErrorCode(new Error('MALFORMED_ID: malformed id 0Af000000000000AAA'))).toBe(
      'MALFORMED_ID',
    );
    expect(orgErrorCode(new Error('something else'))).toBeUndefined();
    expect(orgErrorCode('a string')).toBeUndefined();
    expect(orgErrorCode(null)).toBeUndefined();
  });

  it('turns "no such thing" into NOT_FOUND with a remediation that names the lookup tools', () => {
    const classified = classifyOrgError(
      orgError('NOT_FOUND', 'The requested resource does not exist'),
    );

    expect(classified.code).toBe('NOT_FOUND');
    expect(classified.message).toContain('NOT_FOUND');
    expect(classified.message).toContain('The requested resource does not exist');
    expect(classified.remediation).toContain('describe_object');
    expect(classified.remediation).not.toContain('retry');
  });

  it('turns a malformed request into INVALID_ARGUMENT that says to fix the argument', () => {
    for (const code of ['MALFORMED_ID', 'MALFORMED_QUERY', 'JSON_PARSER_ERROR']) {
      const classified = classifyOrgError(orgError(code, 'detail'));
      expect(classified.code).toBe('INVALID_ARGUMENT');
      expect(classified.message).toContain(code);
      expect(classified.remediation).toContain('Fix the argument');
    }
  });

  it('mentions field-level security for INVALID_FIELD, since "no such column" also means "no access"', () => {
    const classified = classifyOrgError(
      orgError('INVALID_FIELD', "No such column 'Ext_Id__c' on entity 'Account'."),
    );

    expect(classified.code).toBe('INVALID_ARGUMENT');
    expect(classified.remediation).toContain('field-level security');
    expect(classified.remediation).toContain('describe_object');
  });

  it('keeps a permission refusal as UPSTREAM_ERROR but says it is about the user, not the org', () => {
    const classified = classifyOrgError(orgError('INSUFFICIENT_ACCESS_OR_READONLY', 'nope'));

    expect(classified.code).toBe('UPSTREAM_ERROR');
    expect(classified.message).toContain('for the authenticated user');
    expect(classified.remediation).toContain('permission set');
  });

  it('sends an expired session to re-authentication', () => {
    const classified = classifyOrgError(
      orgError('INVALID_SESSION_ID', 'Session expired or invalid'),
    );

    expect(classified.code).toBe('UPSTREAM_ERROR');
    expect(classified.remediation).toContain('sf org login web');
  });

  it('sends a missing local path to --project-dir, not to the org', () => {
    const classified = classifyOrgError(
      new Error('C:\\work\\no-such-dir: File or folder not found'),
    );

    expect(classified.code).toBe('INVALID_ARGUMENT');
    expect(classified.message).toContain('does not exist on the machine running this server');
    expect(classified.remediation).toContain('--project-dir');
    expect(classified.remediation).not.toContain('sf org display');
  });

  it('never renders an empty detail: an error with no message is described by name', () => {
    expect(classifyOrgError(new Error('')).message).toBe(
      'The org rejected or failed the request: the library gave no message (Error)',
    );
    expect(
      classifyOrgError(Object.assign(new Error('   '), { errorCode: 'INVALID_SESSION_ID' }))
        .message,
    ).toContain('the library gave no message (INVALID_SESSION_ID)');
  });

  it('falls back to the generic reachability advice for an unrecognised failure', () => {
    for (const cause of [
      new Error('INVALID_CROSS_REFERENCE_KEY'),
      'a string',
      { odd: true },
      null,
    ]) {
      const classified = classifyOrgError(cause);
      expect(classified.code).toBe('UPSTREAM_ERROR');
      expect(classified.message).toContain('rejected or failed');
      expect(classified.remediation).toContain('sf org display');
    }
  });
});
