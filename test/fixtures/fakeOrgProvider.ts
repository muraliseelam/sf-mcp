/**
 * The one seam tests mock. DESIGN.md §3, §14.
 *
 * There is no second escape hatch, which is what makes "no test touches a live
 * org" a property of the architecture rather than of everyone's discipline.
 */

import type { EnqueueApexTestsRequest } from '../../src/salesforce/apexTests.js';
import { toOrgIdentity, type OrganizationRow } from '../../src/salesforce/orgIdentity.js';
import type {
  DeployStartResult,
  DeployStatusResult,
  DescribeSObjectResult,
  DmlRequest,
  ExecuteAnonymousInput,
  FileProperties,
  ListMetadataQuery,
  OrgConnection,
  OrgLimit,
  OrgProvider,
  OrgWriteConnection,
  QueryResult,
  RawDmlResult,
  RawExecuteAnonymousResult,
  ResolvedConnection,
  RetrieveMetadataInput,
  RetrieveMetadataResult,
  RetrievedFile,
  ValidateDeployInput,
  WriteOrgProvider,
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

  // --- The write surface -----------------------------------------------------

  /** The deploy id `validateDeploy` hands back. */
  deployId?: string;
  /** Components the source is pretended to resolve to. */
  deployComponentCount?: number;
  /** The test run id `enqueueApexTests` hands back. */
  testRunId?: string;
  /**
   * The raw execute-anonymous response. Deliberately typed as the raw shape, so
   * a test can hand back nulls, strings where booleans belong, and other things
   * a real org has been known to send.
   */
  executeAnonymousResponse?: RawExecuteAnonymousResult;
  /**
   * The raw DML response.
   *
   * `unknown` rather than `RawDmlResult[]` so a test can return a short list, a
   * non-array or `null` — the three shapes that must not become a report of
   * success, and which the declared return type would otherwise forbid a test
   * from producing at all.
   */
  dmlResponse?: unknown;
  /**
   * Thrown by a write member, so a rate-limit or refusal test can fail exactly
   * one call. A function form lets a test fail the first N attempts and then
   * succeed, which is how the retry curve is exercised.
   */
  writeFailures?: Readonly<
    Partial<Record<keyof OrgWriteConnection, Error | ((attempt: number) => Error | null)>>
  >;
}

export interface FakeOrgProvider extends OrgProvider, WriteOrgProvider {
  /** Call counts, so a test can assert that startup opened no connection. */
  calls: {
    listAuthorizations: number;
    getDefaultTarget: number;
    getConnection: number;
    getWriteConnection: number;
  };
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
  /**
   * Every side effect, so a test can prove one did **not** happen. This is the
   * counter that makes "a refused call enqueues nothing" an assertion rather
   * than an assumption.
   */
  writes: {
    validateDeploy: number;
    enqueueApexTests: number;
    executeAnonymousApex: number;
    runDml: number;
  };
  /** The exact arguments of every validation, so `checkOnly` can be asserted. */
  validations: ValidateDeployInput[];
  /** The exact arguments of every test enqueue. */
  enqueuedTestRuns: EnqueueApexTestsRequest[];
  /** Every anonymous block this server asked the org to run. */
  executedApex: ExecuteAnonymousInput[];
  /** Every DML request, so `allOrNone` and the record set can be asserted. */
  dmlRequests: DmlRequest[];
}

export const SANDBOX_ROW: OrganizationRow = {
  Id: '00D000000000001AAA',
  IsSandbox: true,
  TrialExpirationDate: null,
  OrganizationType: 'Enterprise Edition',
  InstanceName: 'CS123',
};

export function fakeOrgProvider(options: FakeOrgProviderOptions = {}): FakeOrgProvider {
  const calls = {
    listAuthorizations: 0,
    getDefaultTarget: 0,
    getConnection: 0,
    getWriteConnection: 0,
  };
  const queries: string[] = [];
  const apiCalls = { describe: 0, listMetadata: 0, retrieve: 0, limits: 0, deploy: 0 };
  const writes = { validateDeploy: 0, enqueueApexTests: 0, executeAnonymousApex: 0, runDml: 0 };
  const validations: ValidateDeployInput[] = [];
  const enqueuedTestRuns: EnqueueApexTestsRequest[] = [];
  const executedApex: ExecuteAnonymousInput[] = [];
  const dmlRequests: DmlRequest[] = [];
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

  /**
   * The write surface, as a **separate object**. Mirroring the production split
   * matters here: if the fake bolted the write members onto `connection`, a
   * Tier 0 tool could reach them in a test and the test suite would be proving
   * something the shipped types do not.
   */
  function failWriteIfAsked(member: keyof OrgWriteConnection, attempt: number): void {
    const configured = options.writeFailures?.[member];
    if (configured === undefined) return;
    const failure = typeof configured === 'function' ? configured(attempt) : configured;
    if (failure !== null) throw failure;
  }

  const writeConnection: OrgWriteConnection = {
    validateDeploy(input: ValidateDeployInput): Promise<DeployStartResult> {
      writes.validateDeploy += 1;
      validations.push(input);
      failWriteIfAsked('validateDeploy', writes.validateDeploy);
      return Promise.resolve({
        deployId: options.deployId ?? '0Af000000000001AAA',
        componentCount: options.deployComponentCount ?? input.include.length,
      });
    },

    enqueueApexTests(request: EnqueueApexTestsRequest): Promise<{ testRunId: string }> {
      writes.enqueueApexTests += 1;
      enqueuedTestRuns.push(request);
      failWriteIfAsked('enqueueApexTests', writes.enqueueApexTests);
      return Promise.resolve({ testRunId: options.testRunId ?? '707000000000001AAA' });
    },

    executeAnonymousApex(input: ExecuteAnonymousInput): Promise<RawExecuteAnonymousResult> {
      writes.executeAnonymousApex += 1;
      executedApex.push(input);
      failWriteIfAsked('executeAnonymousApex', writes.executeAnonymousApex);
      // The default is a *successful* execution rather than an empty object,
      // because an empty object is a response `normalizeExecuteAnonymous`
      // refuses — and a test asserting the happy path should not have to
      // rediscover that.
      return Promise.resolve(options.executeAnonymousResponse ?? { compiled: true, success: true });
    },

    runDml(request: DmlRequest): Promise<readonly RawDmlResult[]> {
      writes.runDml += 1;
      dmlRequests.push(request);
      failWriteIfAsked('runDml', writes.runDml);
      if (options.dmlResponse !== undefined) {
        // Cast because the whole point of the option is to produce a response
        // the declared type forbids. This is a fake standing in for an org, and
        // an org is not bound by our interfaces.
        return Promise.resolve(options.dmlResponse as readonly RawDmlResult[]);
      }
      // One success per submitted record, with a synthetic id. Matching the
      // submitted count is deliberate: a fake that returned a short list would
      // make every happy-path test trip the "did not account for every record"
      // refusal, and that refusal deserves its own explicit test instead.
      return Promise.resolve(
        request.records.map((record, index) => ({
          id: typeof record['Id'] === 'string' ? record['Id'] : syntheticId(index),
          success: true,
          created: request.operation === 'insert' || request.operation === 'upsert',
          errors: [],
        })),
      );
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
    writes,
    validations,
    enqueuedTestRuns,
    executedApex,
    dmlRequests,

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

    getWriteConnection(): Promise<OrgWriteConnection> {
      calls.getWriteConnection += 1;
      return Promise.resolve(writeConnection);
    },
  };
}

function canned<T>(response: QueryResult<unknown> | undefined): QueryResult<T> {
  if (response === undefined) return { done: true, totalSize: 0, records: [] };
  return response as QueryResult<T>;
}

/**
 * A plausible 18-character record id for a record the fake pretends to create.
 *
 * Shaped like a real one — `001` is the Account prefix — because a test that
 * asserts on an id should be asserting on something that would pass the same
 * validation a real id does.
 */
function syntheticId(index: number): string {
  return `001${String(index).padStart(12, '0')}AAA`;
}
