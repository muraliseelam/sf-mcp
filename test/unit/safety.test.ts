/**
 * The safety model. DESIGN.md §8.1, §8.2, §8.5, failure-table rows 5, 17–19.
 *
 * The two-phase machinery was built and tested here before any tool could reach
 * it. The Tier 2 tools now do (see `mutatingTools.test.ts`); this file keeps the
 * gate's own contract, caller-free, so a change to the gate is argued for here
 * rather than discovered through a tool.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import {
  SafetyTier,
  SAFETY_TIERS,
  flagForTier,
  flagsForTier,
  isTierEnabled,
  tierName,
} from '../../src/safety/tiers.js';
import {
  CONFIRMATION_MEMORY_MS,
  CONFIRMATION_TTL_MS,
  ConfirmationRegistry,
  assertProductionWriteAllowed,
  assertTierAllowed,
  computeConfirmationToken,
  confirmChangePlan,
  createChangePlan,
  createProcessNonce,
  verifyConfirmation,
  type ConfirmationRecord,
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

  it('names the flag that distinguishes each tier', () => {
    expect(flagForTier(SafetyTier.Read)).toBeNull();
    expect(flagForTier(SafetyTier.SideEffecting)).toBe('--allow-write');
    expect(flagForTier(SafetyTier.Mutating)).toBe('--allow-mutating');
  });

  it('names every flag a tier needs, in the order they would be typed', () => {
    // Tier 2 needs both. An instruction naming only --allow-mutating would send
    // someone to a server that refuses to start.
    expect(flagsForTier(SafetyTier.Read)).toEqual([]);
    expect(flagsForTier(SafetyTier.SideEffecting)).toEqual(['--allow-write']);
    expect(flagsForTier(SafetyTier.Mutating)).toEqual(['--allow-write', '--allow-mutating']);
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
      verifyConfirmation({ currentPlan: plan, providedToken: plan.confirmationToken }),
    ).not.toThrow();
  });

  it('requires a token, and returns the plan rather than an error when none is given', () => {
    const plan = createChangePlan(planInput, deps);

    try {
      verifyConfirmation({ currentPlan: plan, providedToken: undefined });
      expect.unreachable('should have thrown');
    } catch (cause) {
      const error = cause as SfMcpError;
      expect(error.code).toBe('CONFIRMATION_REQUIRED');
      expect(error.message).toContain('Nothing has been executed');
      expect(error.message).toContain('1 listed effect');
    }
  });

  it('refuses an expired confirmation — through the ledger, the only place expiry can be decided', () => {
    // The shipped check compared `currentPlan.expiresAt` against now. But
    // `currentPlan` is recomputed at confirmation time, so its expiry was always
    // five minutes in the future and the check could never fire; and the token
    // carries no issue time (`expiresAt` is outside the hash), so nothing about
    // a returned token said when it was issued. Only a ledger that remembers
    // when it handed a token out can answer this — see `ConfirmationRegistry`.
    const plan = createChangePlan(planInput, deps);
    let now = NOW;
    const registry = new ConfirmationRegistry({ now: () => now });
    registry.issue(plan.confirmationToken, recordFor());

    now = NOW + CONFIRMATION_TTL_MS + 1;
    try {
      confirmChangePlan({
        registry,
        currentPlan: plan,
        providedToken: plan.confirmationToken,
        orgId18: planInput.targetOrg.orgId18,
        alias: planInput.targetOrg.alias,
      });
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect((cause as SfMcpError).code).toBe('CONFIRMATION_EXPIRED');
    }
  });

  function recordFor(): ConfirmationRecord {
    return {
      orgId18: planInput.targetOrg.orgId18,
      alias: planInput.targetOrg.alias,
      kind: 'deploy',
      toolName: 'deploy_validate',
      expiresAt: NOW + CONFIRMATION_TTL_MS,
    };
  }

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

describe('the confirmation ledger (§8.5)', () => {
  const ORG = { orgId18: '00D000000000001AAA', alias: 'uat' };
  const OTHER = { orgId18: '00D000000000002AAA', alias: 'prod' };

  function record(overrides: Partial<ConfirmationRecord> = {}): ConfirmationRecord {
    return {
      orgId18: ORG.orgId18,
      alias: ORG.alias,
      kind: 'dml',
      toolName: 'dml_records',
      expiresAt: NOW + CONFIRMATION_TTL_MS,
      ...overrides,
    };
  }

  function ledger(options: { maxLive?: number } = {}) {
    let now = NOW;
    const registry = new ConfirmationRegistry({
      now: () => now,
      ...(options.maxLive === undefined ? {} : { maxLive: options.maxLive }),
    });
    return {
      registry,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  function refusal(act: () => unknown): SfMcpError {
    try {
      act();
    } catch (cause) {
      return cause as SfMcpError;
    }
    return expect.unreachable('should have thrown');
  }

  it('accepts an issued token exactly once', () => {
    const { registry } = ledger();
    registry.issue('t1', record());

    expect(registry.consume({ token: 't1', ...ORG })).toMatchObject({ toolName: 'dml_records' });

    const again = refusal(() => registry.consume({ token: 't1', ...ORG }));
    expect(again.code).toBe('CONFIRMATION_MISMATCH');
    expect(again.message).toContain('already been used');
    expect(again.message).toContain('Nothing has been executed');
  });

  it('refuses a token it never issued, and says that rather than "mismatch"', () => {
    const { registry } = ledger();

    const error = refusal(() => registry.consume({ token: 'never-issued', ...ORG }));

    expect(error.code).toBe('CONFIRMATION_MISMATCH');
    expect(error.message).toContain('not issued by this server');
  });

  it('refuses a token past its five minutes, and spends it in the refusing', () => {
    const { registry, advance } = ledger();
    registry.issue('t1', record());
    advance(CONFIRMATION_TTL_MS + 1);

    expect(refusal(() => registry.consume({ token: 't1', ...ORG })).code).toBe(
      'CONFIRMATION_EXPIRED',
    );
    // Presenting spends, whatever the outcome: the second refusal is "used".
    expect(refusal(() => registry.consume({ token: 't1', ...ORG })).message).toContain(
      'already been used',
    );
  });

  it('accepts a token one millisecond before expiry', () => {
    const { registry, advance } = ledger();
    registry.issue('t1', record());
    advance(CONFIRMATION_TTL_MS - 1);

    expect(() => registry.consume({ token: 't1', ...ORG })).not.toThrow();
  });

  it('refuses a token against a different org, naming both orgs', () => {
    const { registry } = ledger();
    registry.issue('t1', record());

    const error = refusal(() => registry.consume({ token: 't1', ...OTHER }));

    expect(error.code).toBe('CONFIRMATION_MISMATCH');
    expect(error.message).toContain('"uat" (00D000000000001AAA)');
    expect(error.message).toContain('"prod" (00D000000000002AAA)');
    expect(error.remediation).toContain('"prod"');
    // And it is spent: the right org cannot use it either now.
    expect(refusal(() => registry.consume({ token: 't1', ...ORG })).message).toContain(
      'already been used',
    );
  });

  it('forgets spent and expired tokens once even "already used" would be stale', () => {
    const { registry, advance } = ledger();
    registry.issue('t1', record());
    registry.consume({ token: 't1', ...ORG });
    advance(CONFIRMATION_TTL_MS + CONFIRMATION_MEMORY_MS + 1);

    expect(refusal(() => registry.consume({ token: 't1', ...ORG })).message).toContain(
      'not issued by this server',
    );
    expect(registry.liveCount).toBe(0);
  });

  it('bounds live confirmations, evicting the oldest', () => {
    const { registry } = ledger({ maxLive: 2 });
    registry.issue('a', record());
    registry.issue('b', record());
    registry.issue('c', record());

    expect(registry.liveCount).toBe(2);
    expect(refusal(() => registry.consume({ token: 'a', ...ORG })).message).toContain('not issued');
    expect(() => registry.consume({ token: 'c', ...ORG })).not.toThrow();
  });

  describe('confirmChangePlan', () => {
    const deps = { now: () => NOW, processNonce: 'test-nonce' };
    const planInput: PlanInput = {
      kind: 'dml',
      targetOrg: { ...ORG, isProduction: false },
      summary: 'update 1 Account record in "uat"',
      effects: [{ verb: 'update', target: 'Account:001000000000001AAA' }],
      reversible: false,
    };

    it('treats no token as the request for a preview', () => {
      const { registry } = ledger();
      const plan = createChangePlan(planInput, deps);

      const error = refusal(() =>
        confirmChangePlan({ registry, currentPlan: plan, providedToken: undefined, ...ORG }),
      );

      expect(error.code).toBe('CONFIRMATION_REQUIRED');
      expect(registry.liveCount).toBe(0);
    });

    it('returns normally exactly once for a matching, issued, live token', () => {
      const { registry } = ledger();
      const plan = createChangePlan(planInput, deps);
      registry.issue(plan.confirmationToken, record());

      const input = { registry, currentPlan: plan, providedToken: plan.confirmationToken, ...ORG };
      expect(() => confirmChangePlan(input)).not.toThrow();
      expect(refusal(() => confirmChangePlan(input)).message).toContain('already been used');
    });

    it('consumes before comparing, so a token presented against a changed plan is spent', () => {
      const { registry } = ledger();
      const previewed = createChangePlan(planInput, deps);
      registry.issue(previewed.confirmationToken, record());
      const enlarged = createChangePlan(
        {
          ...planInput,
          effects: [...planInput.effects, { verb: 'delete', target: 'Account:001000000000002AAA' }],
        },
        deps,
      );

      const error = refusal(() =>
        confirmChangePlan({
          registry,
          currentPlan: enlarged,
          providedToken: previewed.confirmationToken,
          ...ORG,
        }),
      );

      expect(error.code).toBe('CONFIRMATION_MISMATCH');
      // The original plan cannot be confirmed with it now either.
      expect(
        refusal(() =>
          confirmChangePlan({
            registry,
            currentPlan: previewed,
            providedToken: previewed.confirmationToken,
            ...ORG,
          }),
        ).message,
      ).toContain('already been used');
    });
  });
});
