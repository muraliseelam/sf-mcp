/**
 * The error contract. DESIGN.md §4.1.
 *
 * `remediation` is part of the API surface: it reaches a model inside the tool
 * result and is what turns "it failed" into "run this command". These tests hold
 * it to that standard rather than checking it merely exists.
 */

import { describe, expect, it } from 'vitest';

import {
  SF_MCP_ERROR_CODES,
  SfMcpError,
  describeCause,
  isSfMcpError,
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
      ].sort(),
    );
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
