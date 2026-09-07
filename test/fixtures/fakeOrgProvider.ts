/**
 * The one seam tests mock. DESIGN.md §3, §14.
 *
 * There is no second escape hatch, which is what makes "no test touches a live
 * org" a property of the architecture rather than of everyone's discipline.
 */

import { toOrgIdentity, type OrganizationRow } from '../../src/salesforce/orgIdentity.js';
import type {
  OrgConnection,
  OrgProvider,
  QueryResult,
  ResolvedConnection,
} from '../../src/salesforce/orgProvider.js';
import type { AuthorizedOrg } from '../../src/salesforce/orgResolution.js';
import type { OrgIdentity } from '../../src/types.js';

export interface FakeOrgProviderOptions {
  authorizations?: readonly AuthorizedOrg[];
  defaultTarget?: string | undefined;
  identity?: OrgIdentity;
  alias?: string;
  /** Replays a canned result per query string; the default answers nothing. */
  queryResponses?: Readonly<Record<string, QueryResult<unknown>>>;
}

export interface FakeOrgProvider extends OrgProvider {
  /** Call counts, so a test can assert that startup opened no connection. */
  calls: { listAuthorizations: number; getDefaultTarget: number; getConnection: number };
  /** Every SOQL string the fake was asked for, in order. */
  queries: string[];
}

export const SANDBOX_ROW: OrganizationRow = {
  Id: '00D000000000001AAA',
  IsSandbox: true,
  TrialExpirationDate: null,
  OrganizationType: 'Enterprise Edition',
  InstanceName: 'CS123',
};

export function fakeOrgProvider(options: FakeOrgProviderOptions = {}): FakeOrgProvider {
  const calls = { listAuthorizations: 0, getDefaultTarget: 0, getConnection: 0 };
  const queries: string[] = [];
  const identity = options.identity ?? toOrgIdentity(SANDBOX_ROW);

  const connection: OrgConnection = {
    instanceUrl: 'https://example.my.salesforce.com',
    username: 'sam@example.com.uat',
    apiVersion: '62.0',

    query<T>(soql: string): Promise<QueryResult<T>> {
      queries.push(soql);
      return Promise.resolve(canned<T>(options.queryResponses?.[soql]));
    },
    queryMore<T>(nextRecordsUrl: string): Promise<QueryResult<T>> {
      queries.push(nextRecordsUrl);
      return Promise.resolve(canned<T>(options.queryResponses?.[nextRecordsUrl]));
    },
    toolingQuery<T>(soql: string): Promise<QueryResult<T>> {
      queries.push(soql);
      return Promise.resolve(canned<T>(options.queryResponses?.[soql]));
    },
  };

  const resolved: ResolvedConnection = {
    connection,
    identity,
    alias: options.alias ?? 'uat',
    impliedByOnlyOrg: false,
  };

  return {
    calls,
    queries,

    listAuthorizations(): Promise<readonly AuthorizedOrg[]> {
      calls.listAuthorizations += 1;
      return Promise.resolve(
        options.authorizations ?? [{ username: 'sam@example.com.uat', aliases: ['uat'] }],
      );
    },

    getDefaultTarget(): Promise<string | undefined> {
      calls.getDefaultTarget += 1;
      return Promise.resolve(options.defaultTarget);
    },

    getConnection(): Promise<ResolvedConnection> {
      calls.getConnection += 1;
      return Promise.resolve(resolved);
    },
  };
}

function canned<T>(response: QueryResult<unknown> | undefined): QueryResult<T> {
  if (response === undefined) return { done: true, totalSize: 0, records: [] };
  return response as QueryResult<T>;
}
