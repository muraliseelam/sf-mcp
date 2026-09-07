/**
 * The safety model. DESIGN.md §8.1, §8.2, §8.5, failure-table rows 5, 17–19.
 *
 * Q1, as decided: v1 registers no Tier 2 tool. The two-phase machinery below is
 * therefore tested without a caller — deliberately, so the write path is
 * reviewable before it is reachable.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import {
  SafetyTier,
  SAFETY_TIERS,
  flagForTier,
  isTierEnabled,
  tierName,
} from '../../src/safety/tiers.js';
import {
  CONFIRMATION_TTL_MS,
  assertProductionWriteAllowed,
  assertTierAllowed,
  computeConfirmationToken,
  createChangePlan,
  createProcessNonce,
  verifyConfirmation,
  type PlanInput,
} from '../../src/safety/writeGate.js';
import {
  ORGANIZATION_QUERY,
  assumedProductionIdentity,
  resolveOrgIdentity,
  toOrgIdentity,
  type OrganizationRow,
} from '../../src/salesforce/orgIdentity.js';
import type { OrgIdentity } from '../../src/types.js';

const NOW = Date.parse('2026-09-07T09:00:00.000Z');

function row(overrides: Partial<OrganizationRow> = {}): OrganizationRow {
  return {
    Id: '00D000000000001AAA',
    IsSandbox: false,
    TrialExpirationDate: null,
    OrganizationType: 'Enterprise Edition',
    InstanceName: 'NA123',
    ...overrides,
  };
}

describe('tiers', () => {
  it('orders read below side-effecting below mutating', () => {
    expect(SafetyTier.Read).toBeLessThan(SafetyTier.SideEffecting);
    expect(SafetyTier.SideEffecting).toBeLessThan(SafetyTier.Mutating);
    expect(SAFETY_TIERS).toHaveLength(3);
  });

  it('enables a tier only at or below the ceiling', () => {
    expect(isTierEnabled(SafetyTier.Read, SafetyTier.Read)).toBe(true);
    expect(isTierEnabled(SafetyTier.SideEffecting, SafetyTier.Read)).toBe(false);
    expect(isTierEnabled(SafetyTier.SideEffecting, SafetyTier.SideEffecting)).toBe(true);
    expect(isTierEnabled(SafetyTier.Mutating, SafetyTier.SideEffecting)).toBe(false);
  });

  it('names the flag that would enable each tier', () => {
    expect(flagForTier(SafetyTier.Read)).toBeNull();
    expect(flagForTier(SafetyTier.SideEffecting)).toBe('--allow-write');
    expect(flagForTier(SafetyTier.Mutating)).toBe('--allow-write');
  });

  it('names each tier for error text', () => {
    expect(tierName(SafetyTier.Read)).toBe('read');
    expect(tierName(SafetyTier.SideEffecting)).toBe('side-effecting');
    expect(tierName(SafetyTier.Mutating)).toBe('mutating');
  });
});

describe('production detection (§8.2)', () => {
  it('treats a non-sandbox org with no trial date as production', () => {
    const identity = toOrgIdentity(row());

    expect(identity.isProduction).toBe(true);
    expect(identity.assumedProduction).toBe(false);
  });

  it('treats a sandbox as not production', () => {
    expect(toOrgIdentity(row({ IsSandbox: true })).isProduction).toBe(false);
  });

  it('treats a trial or Developer Edition org as not production', () => {
    // `IsSandbox` is false for a DE org; without the trial check, every scratch
    // org would be gated as production and the control would be switched off.
    const identity = toOrgIdentity(
      row({ IsSandbox: false, TrialExpirationDate: '2026-12-01T00:00:00.000Z' }),
    );

    expect(identity.isProduction).toBe(false);
  });

  it('normalises a missing trial date to null', () => {
    const identity = toOrgIdentity(row({ TrialExpirationDate: undefined as unknown as null }));

    expect(identity.trialExpirationDate).toBeNull();
  });

  it('queries exactly the documented columns', () => {
    expect(ORGANIZATION_QUERY).toBe(
      'SELECT Id, IsSandbox, TrialExpirationDate, OrganizationType, InstanceName FROM Organization LIMIT 1',
    );
  });

  describe('row 5: fail closed', () => {
    it('assumes production when the query throws', async () => {
      const identity = await resolveOrgIdentity(() =>
        Promise.reject(new Error('INSUFFICIENT_ACCESS')),
      );

      expect(identity.isProduction).toBe(true);
      expect(identity.assumedProduction).toBe(true);
    });

    it('assumes production when the query returns no rows', async () => {
      const identity = await resolveOrgIdentity(() => Promise.resolve({ records: [] }));

      expect(identity.assumedProduction).toBe(true);
    });

    it('keeps a known org id in the fallback, so the message can name the org', () => {
      expect(assumedProductionIdentity('00D999').orgId18).toBe('00D999');
      expect(assumedProductionIdentity(null).orgId18).toBe('unknown');
    });

    it('does not assume when the query succeeds', async () => {
      const identity = await resolveOrgIdentity(() =>
        Promise.resolve({ records: [row({ IsSandbox: true })] }),
      );

      expect(identity.assumedProduction).toBe(false);
      expect(identity.isProduction).toBe(false);
    });
  });
});

describe('row 17: tier gate', () => {
  it('allows a tool at or below the ceiling', () => {
    expect(() => assertTierAllowed('soql_query', SafetyTier.Read, SafetyTier.Read)).not.toThrow();
  });

  it('refuses a tool above the ceiling and names the flag', () => {
    const act = () =>
      assertTierAllowed('deploy_validate', SafetyTier.SideEffecting, SafetyTier.Read);

    expect(act).toThrow(SfMcpError);
    expect(act).toThrow(/side-effecting tool.*--allow-write/s);
  });
});

describe('row 18: production write gate', () => {
  const sandbox: OrgIdentity = toOrgIdentity(row({ IsSandbox: true }));
  const production: OrgIdentity = toOrgIdentity(row());
  const unknown: OrgIdentity = assumedProductionIdentity('00D000000000009AAA');

  it('allows a sandbox write', () => {
    expect(() => assertProductionWriteAllowed(sandbox, 'uat', false)).not.toThrow();
  });

  it('refuses a production write without the flag, naming the org and alias', () => {
    const act = () => assertProductionWriteAllowed(production, 'prod', false);

    expect(act).toThrow(SfMcpError);
    expect(act).toThrow(/Refusing to write to "prod" \(00D000000000001AAA\)/);
    expect(act).toThrow(/this org is production/);
  });

  it('allows a production write once the flag is explicit', () => {
    expect(() => assertProductionWriteAllowed(production, 'prod', true)).not.toThrow();
  });

  it('refuses an unidentified org on the same terms, with a different explanation', () => {
    // Same behaviour, different reason — "we could not tell" must not read as
    // "it is production", or the user cannot fix the underlying permission.
    const act = () => assertProductionWriteAllowed(unknown, 'mystery', false);

    expect(act).toThrow(/could not be identified, so it is treated as production/);

    try {
      act();
    } catch (cause) {
      expect((cause as SfMcpError).remediation).toContain('query the Organization object');
    }
  });
});

describe('two-phase confirmation (§8.5)', () => {
  const deps = { now: () => NOW, processNonce: 'test-nonce' };
  const planInput: PlanInput = {
    kind: 'deploy',
    targetOrg: { alias: 'uat', orgId18: '00D000000000001AAA', isProduction: false },
    summary: 'deploy 1 component to uat',
    effects: [{ verb: 'update', target: 'ApexClass:AccountService' }],
    reversible: false,
  };

  it('issues a plan with a token and a five-minute expiry', () => {
    const plan = createChangePlan(planInput, deps);

    expect(plan.confirmationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.expiresAt).toBe(new Date(NOW + CONFIRMATION_TTL_MS).toISOString());
    expect(plan.requiresProductionFlag).toBe(false);
  });

  it('marks a production plan as requiring the production flag', () => {
    const plan = createChangePlan(
      { ...planInput, targetOrg: { ...planInput.targetOrg, isProduction: true } },
      deps,
    );

    expect(plan.requiresProductionFlag).toBe(true);
  });

  it('accepts the token it issued', () => {
    const plan = createChangePlan(planInput, deps);

    expect(() =>
      verifyConfirmation({ currentPlan: plan, providedToken: plan.confirmationToken, now: NOW }),
    ).not.toThrow();
  });

  it('requires a token, and returns the plan rather than an error when none is given', () => {
    const plan = createChangePlan(planInput, deps);

    try {
      verifyConfirmation({ currentPlan: plan, providedToken: undefined, now: NOW });
      expect.unreachable('should have thrown');
    } catch (cause) {
      const error = cause as SfMcpError;
      expect(error.code).toBe('CONFIRMATION_REQUIRED');
      expect(error.message).toContain('Nothing has been executed');
      expect(error.message).toContain('1 listed effect');
    }
  });

  it('refuses an expired confirmation', () => {
    const plan = createChangePlan(planInput, deps);

    try {
      verifyConfirmation({
        currentPlan: plan,
        providedToken: plan.confirmationToken,
        now: NOW + CONFIRMATION_TTL_MS + 1,
      });
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect((cause as SfMcpError).code).toBe('CONFIRMATION_EXPIRED');
    }
  });

  it('row 19: refuses a token issued for a different set of effects', () => {
    // A model must not be able to preview a one-class deploy and then execute a
    // fifty-class one with the same token.
    const previewed = createChangePlan(planInput, deps);
    const enlarged = createChangePlan(
      {
        ...planInput,
        summary: 'deploy 50 components to uat',
        effects: [...planInput.effects, { verb: 'update', target: 'ApexClass:BillingService' }],
      },
      deps,
    );

    try {
      verifyConfirmation({
        currentPlan: enlarged,
        providedToken: previewed.confirmationToken,
        now: NOW,
      });
      expect.unreachable('should have thrown');
    } catch (cause) {
      const error = cause as SfMcpError;
      expect(error.code).toBe('CONFIRMATION_MISMATCH');
      expect(error.message).toContain('Nothing has been executed');
    }
  });

  it('binds the token to the org, so a plan cannot be replayed elsewhere', () => {
    const forUat = createChangePlan(planInput, deps);
    const forProd = createChangePlan(
      { ...planInput, targetOrg: { ...planInput.targetOrg, orgId18: '00D000000000002AAA' } },
      deps,
    );

    expect(forProd.confirmationToken).not.toBe(forUat.confirmationToken);
  });

  it('binds the token to the process, so it cannot survive a restart', () => {
    const first = createChangePlan(planInput, { now: () => NOW, processNonce: 'nonce-a' });
    const second = createChangePlan(planInput, { now: () => NOW, processNonce: 'nonce-b' });

    expect(second.confirmationToken).not.toBe(first.confirmationToken);
  });

  it('hashes the plan, not the object identity: equal plans give equal tokens', () => {
    const unsigned = {
      kind: 'deploy' as const,
      targetOrg: planInput.targetOrg,
      summary: planInput.summary,
      effects: planInput.effects,
      reversible: false,
      requiresProductionFlag: false,
    };

    expect(computeConfirmationToken(unsigned, '00D1', 'n')).toBe(
      computeConfirmationToken({ ...unsigned }, '00D1', 'n'),
    );
  });

  it('mints a distinct nonce per process', () => {
    expect(createProcessNonce()).not.toBe(createProcessNonce());
  });
});
