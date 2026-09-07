/**
 * Production detection. DESIGN.md §8.2.
 *
 * `isProduction = !IsSandbox && TrialExpirationDate === null`.
 *
 * The trial check is not incidental: a Developer Edition or trial org has
 * `IsSandbox = false` but a non-null `TrialExpirationDate`, so treating
 * `!IsSandbox` alone as production would make scratch orgs unusable — which is
 * how a safety control gets switched off by the people it protects.
 */

import type { OrgIdentity } from '../types.js';

export const ORGANIZATION_QUERY =
  'SELECT Id, IsSandbox, TrialExpirationDate, OrganizationType, InstanceName FROM Organization LIMIT 1';

/** The columns of {@link ORGANIZATION_QUERY}, as the API returns them. */
export interface OrganizationRow {
  Id: string;
  IsSandbox: boolean;
  TrialExpirationDate: string | null;
  OrganizationType: string;
  InstanceName: string;
}

export function toOrgIdentity(row: OrganizationRow): OrgIdentity {
  const trialExpirationDate = row.TrialExpirationDate ?? null;
  return {
    orgId18: row.Id,
    isSandbox: row.IsSandbox,
    trialExpirationDate,
    organizationType: row.OrganizationType,
    instanceName: row.InstanceName,
    isProduction: !row.IsSandbox && trialExpirationDate === null,
    assumedProduction: false,
  };
}

/**
 * The fail-closed identity.
 *
 * **Fallback rule (conservative, logged, not configurable):** if the
 * `Organization` query fails for any reason — permissions, API limit, network —
 * we assume production and every Tier 1/2 tool behaves as though the org were
 * production. `assumedProduction` is surfaced in `meta` so a model can explain
 * *why* it is being cautious instead of appearing arbitrary.
 */
export function assumedProductionIdentity(orgId18: string | null): OrgIdentity {
  return {
    orgId18: orgId18 ?? 'unknown',
    isSandbox: false,
    trialExpirationDate: null,
    organizationType: 'unknown',
    instanceName: 'unknown',
    isProduction: true,
    assumedProduction: true,
  };
}

/**
 * Resolves identity through an injected query, applying the fail-closed rule.
 *
 * The query function is injected rather than a `Connection` being passed in, so
 * this rule is unit-tested against every failure shape without a network.
 */
export async function resolveOrgIdentity(
  runQuery: (soql: string) => Promise<{ records: OrganizationRow[] }>,
  fallbackOrgId18: string | null = null,
): Promise<OrgIdentity> {
  try {
    const result = await runQuery(ORGANIZATION_QUERY);
    const row = result.records[0];
    if (row === undefined) {
      // A query that succeeds with no rows should be impossible; treat the
      // impossible case as the dangerous one.
      return assumedProductionIdentity(fallbackOrgId18);
    }
    return toOrgIdentity(row);
  } catch (cause) {
    // Deliberately not rethrown: an unknown org is treated as production, which
    // is the whole point of the rule. The caller sees `assumedProduction: true`.
    void cause;
    return assumedProductionIdentity(fallbackOrgId18);
  }
}
