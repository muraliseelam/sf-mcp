/**
 * The one seam tests mock. DESIGN.md §3, §14.
 *
 * There is no second escape hatch, which is what makes "no test touches a live
 * org" a property of the architecture rather than of everyone's discipline.
 */

import { toOrgIdentity, type OrganizationRow } from '../../src/salesforce/orgIdentity.js';
import type {
  DeployStatusResult,
  DescribeSObjectResult,
  FileProperties,
  ListMetadataQuery,
  OrgConnection,
  OrgLimit,
  OrgProvider,
  QueryResult,
  ResolvedConnection,
  RetrieveMetadataInput,
  RetrieveMetadataResult,
  RetrievedFile,
} from '../../src/salesforce/orgProvider.js';
import type { AuthorizedOrg } from '../../src/salesforce/orgResolution.js';
import type { OrgIdentity } from '../../src/types.js';

export interface FakeOrgProviderOptions {
  authorizations?: readonly AuthorizedOrg[];
  defaultTarget?: string | undefined;
  identity?: OrgIdentity;
  alias?: string;
  /**
   * Distinct identities per alias, so a two-org tool (`diff_orgs`) can be
   * exercised. Without this every alias resolves to one org id and a diff
   * refuses itself as a self-comparison.
   */
  identitiesByAlias?: Readonly<Record<string, OrgIdentity>>;
  /** Replays a canned result per query string; the default answers nothing. */
  queryResponses?: Readonly<Record<string, QueryResult<unknown>>>;
  /** Replays a describe per object name. */
  describeResponses?: Readonly<Record<string, DescribeSObjectResult>>;
  /** Replays a listing per metadata type. */
  metadataResponses?: Readonly<Record<string, readonly FileProperties[]>>;
  /**
   * Replays retrieved file *contents*, keyed `Type:FullName`.
   *
   * Content rather than paths, so a retrieve can be exercised end to end with no
   * filesystem — which is what keeps `retrieve_metadata` and `explain_flow`
   * testable without writing to disk.
   */
  retrieveResponses?: Readonly<Record<string, string>>;
  limitsResponse?: Readonly<Record<string, OrgLimit>>;
  deployResponses?: Readonly<Record<string, DeployStatusResult>>;
  /**
   * Thrown by whichever member is named, so hostile-response tests can make a
   * single call fail without replacing the whole fixture.
   */
  failures?: Readonly<Partial<Record<keyof OrgConnection, Error>>>;
}

export interface FakeOrgProvider extends OrgProvider {
  /** Call counts, so a test can assert that startup opened no connection. */
  calls: { listAuthorizations: number; getDefaultTarget: number; getConnection: number };
  /** Every SOQL string the fake was asked for, in order. */
  queries: string[];
  /** Every non-query call, so a test can assert what was cached and what was not. */
  apiCalls: {
    describe: number;
    listMetadata: number;
    retrieve: number;
    limits: number;
    deploy: number;
  };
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
  const apiCalls = { describe: 0, listMetadata: 0, retrieve: 0, limits: 0, deploy: 0 };
  const identity = options.identity ?? toOrgIdentity(SANDBOX_ROW);

  function failIfAsked(member: keyof OrgConnection): void {
    const failure = options.failures?.[member];
    if (failure !== undefined) throw failure;
  }

  const connection: OrgConnection = {
    instanceUrl: 'https://example.my.salesforce.com',
    username: 'sam@example.com.uat',
    apiVersion: '62.0',

    query<T>(soql: string): Promise<QueryResult<T>> {
      queries.push(soql);
      failIfAsked('query');
      return Promise.resolve(canned<T>(options.queryResponses?.[soql]));
    },
    queryMore<T>(nextRecordsUrl: string): Promise<QueryResult<T>> {
      queries.push(nextRecordsUrl);
      failIfAsked('queryMore');
      return Promise.resolve(canned<T>(options.queryResponses?.[nextRecordsUrl]));
    },
    toolingQuery<T>(soql: string): Promise<QueryResult<T>> {
      queries.push(soql);
      failIfAsked('toolingQuery');
      return Promise.resolve(canned<T>(options.queryResponses?.[soql]));
    },

    describeSObject(objectName: string): Promise<DescribeSObjectResult> {
      apiCalls.describe += 1;
      failIfAsked('describeSObject');
      const described = options.describeResponses?.[objectName];
      if (described === undefined) {
        // The org's own shape for an unknown object: an error, not an empty
        // describe. A fake that returned `{fields: []}` would let a tool pass a
        // test it would fail against a real org.
        return Promise.reject(new Error(`sObject type '${objectName}' is not supported.`));
      }
      return Promise.resolve(described);
    },

    listMetadata(queriesIn: readonly ListMetadataQuery[]): Promise<readonly FileProperties[]> {
      apiCalls.listMetadata += 1;
      failIfAsked('listMetadata');
      return Promise.resolve(
        queriesIn.flatMap((query) => options.metadataResponses?.[query.type] ?? []),
      );
    },

    retrieveMetadata(input: RetrieveMetadataInput): Promise<RetrieveMetadataResult> {
      apiCalls.retrieve += 1;
      failIfAsked('retrieveMetadata');
      const contents = new Map<string, string>();
      const files: RetrievedFile[] = [];
      const missing: { type: string; fullName: string; reason: string }[] = [];

      for (const component of input.components) {
        const body = options.retrieveResponses?.[`${component.type}:${component.fullName}`];
        if (body === undefined) {
          missing.push({
            type: component.type,
            fullName: component.fullName,
            reason: 'The org did not return this component.',
          });
          continue;
        }
        const path = `${input.targetDir}/${component.type}/${component.fullName}`;
        contents.set(path, body);
        files.push({
          type: component.type,
          fullName: component.fullName,
          path,
          bytes: Buffer.byteLength(body, 'utf8'),
        });
      }

      return Promise.resolve({
        files,
        missing,
        readFile: (path) => {
          const body = contents.get(path);
          return body === undefined
            ? Promise.reject(new Error(`ENOENT: no such file, open '${path}'`))
            : Promise.resolve(body);
        },
      });
    },

    limits(): Promise<Readonly<Record<string, OrgLimit>>> {
      apiCalls.limits += 1;
      failIfAsked('limits');
      return Promise.resolve(
        options.limitsResponse ?? { DailyApiRequests: { Max: 15000, Remaining: 14000 } },
      );
    },

    deployStatus(deployId: string): Promise<DeployStatusResult> {
      apiCalls.deploy += 1;
      failIfAsked('deployStatus');
      const status = options.deployResponses?.[deployId];
      return Promise.resolve(status ?? (null as unknown as DeployStatusResult));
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
    apiCalls,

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

    getConnection(alias: string | undefined): Promise<ResolvedConnection> {
      calls.getConnection += 1;
      const requested = alias ?? resolved.alias;
      const perAlias = options.identitiesByAlias?.[requested];
      if (perAlias === undefined) return Promise.resolve(resolved);
      return Promise.resolve({ ...resolved, alias: requested, identity: perAlias });
    },
  };
}

function canned<T>(response: QueryResult<unknown> | undefined): QueryResult<T> {
  if (response === undefined) return { done: true, totalSize: 0, records: [] };
  return response as QueryResult<T>;
}
