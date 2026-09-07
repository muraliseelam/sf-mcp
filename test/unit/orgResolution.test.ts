/**
 * Org resolution. DESIGN.md §5, failure-table rows 1–3.
 *
 * The rule under test throughout: an explicitly-passed org is never quietly
 * replaced by the default. The default is routinely production, so a typo that
 * silently redirects is the worst possible failure mode here.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import { resolveOrg, type AuthorizedOrg } from '../../src/salesforce/orgResolution.js';

const UAT: AuthorizedOrg = { username: 'sam@example.com.uat', aliases: ['uat'] };
const PROD: AuthorizedOrg = { username: 'sam@example.com', aliases: ['prod', 'production'] };
const NO_ALIAS: AuthorizedOrg = { username: 'scratch@example.com', aliases: [] };

function codeOf(act: () => unknown): string {
  try {
    act();
  } catch (cause) {
    if (cause instanceof SfMcpError) return cause.code;
    throw cause;
  }
  throw new Error('Expected an SfMcpError, but nothing was thrown.');
}

describe('row 1: no orgs authenticated', () => {
  it('refuses with the exact login command', () => {
    const act = () =>
      resolveOrg({ requested: undefined, defaultTarget: undefined, authorizations: [] });

    expect(codeOf(act)).toBe('NO_ORGS_AUTHENTICATED');
    expect(act).toThrow(/never creates credentials of its own/);

    try {
      act();
    } catch (cause) {
      expect((cause as SfMcpError).remediation).toContain('sf org login web --alias');
    }
  });

  it('refuses even when an org was explicitly requested', () => {
    expect(
      codeOf(() => resolveOrg({ requested: 'uat', defaultTarget: undefined, authorizations: [] })),
    ).toBe('NO_ORGS_AUTHENTICATED');
  });
});

describe('row 2: explicit alias', () => {
  it('resolves an alias to its username', () => {
    const result = resolveOrg({
      requested: 'uat',
      defaultTarget: 'prod',
      authorizations: [UAT, PROD],
    });

    expect(result).toEqual({
      username: 'sam@example.com.uat',
      alias: 'uat',
      impliedByOnlyOrg: false,
    });
  });

  it('resolves a username directly', () => {
    expect(
      resolveOrg({ requested: 'sam@example.com', defaultTarget: undefined, authorizations: [PROD] })
        .username,
    ).toBe('sam@example.com');
  });

  it('resolves a secondary alias', () => {
    expect(
      resolveOrg({ requested: 'production', defaultTarget: undefined, authorizations: [PROD] })
        .alias,
    ).toBe('production');
  });

  it('NEVER falls back to the default when the alias is unknown', () => {
    // The whole point: a typo must not redirect to whatever is set as default.
    const act = () =>
      resolveOrg({ requested: 'uatt', defaultTarget: 'prod', authorizations: [UAT, PROD] });

    expect(codeOf(act)).toBe('ORG_NOT_FOUND');
    expect(act).toThrow(/not falling back to the default org/);
    expect(act).toThrow(/prod, uat/);
  });

  it('offers a login command for the alias that was actually asked for', () => {
    try {
      resolveOrg({ requested: 'newsandbox', defaultTarget: undefined, authorizations: [UAT] });
    } catch (cause) {
      expect((cause as SfMcpError).remediation).toContain('sf org login web --alias newsandbox');
    }
  });
});

describe('row 3: default org', () => {
  it('uses the configured default when nothing was requested', () => {
    const result = resolveOrg({
      requested: undefined,
      defaultTarget: 'prod',
      authorizations: [UAT, PROD],
    });

    expect(result.alias).toBe('prod');
    expect(result.impliedByOnlyOrg).toBe(false);
  });

  it('refuses when the configured default is not authenticated', () => {
    const act = () =>
      resolveOrg({ requested: undefined, defaultTarget: 'gone', authorizations: [UAT] });

    expect(codeOf(act)).toBe('ORG_NOT_FOUND');
    expect(act).toThrow(/configured default org "gone" is not authenticated/);
  });

  it('uses the only authenticated org, and says that it did', () => {
    const result = resolveOrg({
      requested: undefined,
      defaultTarget: undefined,
      authorizations: [UAT],
    });

    expect(result.username).toBe('sam@example.com.uat');
    // Surfaced so the caller knows an implicit choice was made, even an
    // unambiguous one.
    expect(result.impliedByOnlyOrg).toBe(true);
  });

  it('falls back to the username when the only org has no alias', () => {
    expect(
      resolveOrg({ requested: undefined, defaultTarget: undefined, authorizations: [NO_ALIAS] })
        .alias,
    ).toBe('scratch@example.com');
  });

  it('refuses to pick among several orgs with no default', () => {
    const act = () =>
      resolveOrg({ requested: undefined, defaultTarget: undefined, authorizations: [UAT, PROD] });

    expect(codeOf(act)).toBe('ORG_NOT_FOUND');
    expect(act).toThrow(/2 orgs are authenticated and no default is set/);
    expect(act).toThrow(/prod, uat/);
  });

  it('lists known orgs alphabetically, so the message is stable', () => {
    try {
      resolveOrg({
        requested: undefined,
        defaultTarget: undefined,
        authorizations: [PROD, UAT, NO_ALIAS],
      });
    } catch (cause) {
      expect((cause as SfMcpError).message).toContain('prod, scratch@example.com, uat');
    }
  });
});
