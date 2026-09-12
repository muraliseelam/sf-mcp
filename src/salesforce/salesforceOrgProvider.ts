/**
 * The real `OrgProvider`, over the Salesforce CLI auth store.
 *
 * We **read** the auth store and never write it. This server implements no
 * OAuth, no device flow, no JWT flow and no credential storage: if the CLI
 * cannot resolve an org, neither can we, and we say so with the command that
 * would fix it.
 *
 * Deliberately thin. Every decision — which org, whether it is production —
 * lives in `orgResolution.ts` and `orgIdentity.ts`, which are pure and tested
 * without a network. This file only fetches their inputs and builds a connection.
 */

import { readFile, stat } from 'node:fs/promises';

import { ExecuteService } from '@salesforce/apex-node';
import { AuthInfo, ConfigAggregator, Connection, StateAggregator } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';

import { upstreamError } from '../errors.js';
import type { OrgIdentity } from '../types.js';
import type { EnqueueApexTestsRequest } from './apexTests.js';
import { resolveOrgIdentity, type OrganizationRow } from './orgIdentity.js';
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
} from './orgProvider.js';
import { resolveOrg, type AuthorizedOrg } from './orgResolution.js';

export interface SalesforceOrgProviderOptions {
  /** Pin the REST API version; defaults to the org's maximum. */
  apiVersion?: string | undefined;
}

/**
 * @param options.apiVersion pinned version, or `undefined` for the org maximum.
 */
export function createSalesforceOrgProvider(
  options: SalesforceOrgProviderOptions = {},
): OrgProvider & WriteOrgProvider {
  /**
   * Per-instance, never module scope. A second server in the same process gets
   * its own connections, and nothing survives the provider being discarded.
   */
  const connections = new Map<string, Promise<ResolvedConnection>>();
  const identities = new Map<string, OrgIdentity>();
  /**
   * The underlying jsforce connections, keyed by username.
   *
   * Kept beside the read connections rather than on them: a `ResolvedConnection`
   * exposes only the narrowed `OrgConnection`, and it must stay that way, so the
   * unnarrowed handle a write needs lives here instead.
   */
  const rawConnections = new Map<string, Connection>();
  const writeConnections = new Map<string, OrgWriteConnection>();

  async function listAuthorizations(): Promise<readonly AuthorizedOrg[]> {
    try {
      const authorizations = await AuthInfo.listAllAuthorizations();
      return authorizations.map((auth) => ({
        username: auth.username,
        aliases: auth.aliases ?? [],
      }));
    } catch (cause) {
      throw upstreamError(
        'Reading the Salesforce CLI auth store',
        cause,
        'Run `sf org list` to check the CLI can read its own auth store, then retry.',
      );
    }
  }

  async function getDefaultTarget(): Promise<string | undefined> {
    try {
      const aggregator = await ConfigAggregator.create();
      const value = aggregator.getPropertyValue('target-org');
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch (cause) {
      // A missing or unreadable config is not fatal: it just means there is no
      // default, and `resolveOrg` already handles that case with a clear error.
      void cause;
      return undefined;
    }
  }

  async function connect(alias: string | undefined): Promise<ResolvedConnection> {
    const resolved = resolveOrg({
      requested: alias,
      defaultTarget: await getDefaultTarget(),
      authorizations: await listAuthorizations(),
    });

    const username = await resolveUsername(resolved.username);

    let connection: Connection;
    try {
      const authInfo = await AuthInfo.create({ username });
      connection = await Connection.create({ authInfo });
      if (options.apiVersion !== undefined) {
        connection.setApiVersion(options.apiVersion);
      }
    } catch (cause) {
      throw upstreamError(
        `Connecting to org "${resolved.alias}"`,
        cause,
        `Run \`sf org login web --alias ${resolved.alias}\` to refresh the session, then retry.`,
      );
    }

    rawConnections.set(username, connection);
    const wrapped = wrapConnection(connection, username);
    const identity = await resolveIdentityOnce(resolved.username, wrapped);

    return {
      connection: wrapped,
      identity,
      alias: resolved.alias,
      impliedByOnlyOrg: resolved.impliedByOnlyOrg,
    };
  }

  /**
   * Production status is resolved once per org per process (§8.2). Caching it
   * also means the fail-closed fallback is decided once rather than flapping
   * between calls if the org query is intermittently failing.
   */
  async function resolveIdentityOnce(key: string, connection: OrgConnection): Promise<OrgIdentity> {
    const cached = identities.get(key);
    if (cached !== undefined) return cached;

    const identity = await resolveOrgIdentity((soql) => connection.query<OrganizationRow>(soql));
    identities.set(key, identity);
    return identity;
  }

  /**
   * The write surface, built from the same jsforce connection.
   *
   * It is a *separate object* rather than extra members on the wrapped
   * connection: `OrgConnection` is what every tool body holds, and adding a
   * deploy member to it would put a side effect within reach of all nine Tier 0
   * tools. See the comment on `OrgWriteConnection`.
   */
  function wrapWriteConnection(connection: Connection): OrgWriteConnection {
    return {
      async validateDeploy(input: ValidateDeployInput): Promise<DeployStartResult> {
        const set = ComponentSet.fromSource({
          fsPaths: [input.sourcePath],
          ...(input.include.length === 0
            ? {}
            : {
                include: new ComponentSet(
                  input.include.map((component) => ({
                    type: component.type,
                    fullName: component.fullName,
                  })),
                ),
              }),
        });

        // `input.options` is a `ValidationDeployOptions`, whose `checkOnly` is
        // the literal type `true`. Nothing here widens it, and there is no
        // sibling method that deploys — so this call cannot become a deploy.
        const deploy = await set.deploy({
          usernameOrConnection: connection,
          apiOptions: { ...input.options, runTests: [...input.options.runTests] },
        });

        const deployId = deploy.id;
        if (typeof deployId !== 'string' || deployId.length === 0) {
          throw upstreamError(
            `Starting a validation of "${input.sourcePath}"`,
            new Error('the Metadata API returned no deployment id'),
            'Retry once. If it repeats, run `sf project deploy validate` against the same path to see the raw error.',
          );
        }
        return { deployId, componentCount: set.size };
      },

      async enqueueApexTests(request: EnqueueApexTestsRequest): Promise<{ testRunId: string }> {
        const testRunId = await connection.tooling.runTestsAsynchronous(request);
        if (typeof testRunId !== 'string' || testRunId.length === 0) {
          throw upstreamError(
            'Enqueuing an Apex test run',
            new Error('the Tooling API returned no test run id'),
            'Check the named classes exist with list_apex_classes, then retry.',
          );
        }
        return { testRunId };
      },

      /**
       * Q3, as decided: `@salesforce/apex-node` rather than the bare Tooling
       * endpoint. Not for convenience — the SOAP call it makes is the only one
       * that returns the **debug log**, which the Tooling REST endpoint does not,
       * and hand-rolling that SOAP envelope here would put untested code below
       * the seam.
       *
       * **`includeDebugLog` is not sent to the org**, because there is nothing to
       * send it as: apex-node always attaches a `DebuggingHeader`, so the org
       * always returns a log. The flag decides whether this server *reports* it,
       * which is where the context cost is. The tool's description says so.
       *
       * The response goes up **unnormalised**. `anonymousApex.ts` decides what it
       * means, and is pure and tested against nulls, wrong types and missing
       * fields. An adapter that pre-digested this would move that judgement into
       * the one file no test exercises.
       */
      async executeAnonymousApex(input: ExecuteAnonymousInput): Promise<RawExecuteAnonymousResult> {
        try {
          const service = new ExecuteService(connection);
          // Widened to the raw shape on the way out: the library's declared
          // return type is a promise about the library, not about what this org
          // actually sent, and `anonymousApex.ts` re-checks every field.
          const result: RawExecuteAnonymousResult = await service.executeAnonymous({
            apexCode: input.apexCode,
          });
          return result;
        } catch (cause) {
          throw upstreamError(
            'Executing anonymous Apex',
            cause,
            'Check the org is reachable with `sf org display`. Before running the block again, check the org for any effect this attempt may have had — the request may have reached the org even though the response did not come back.',
          );
        }
      },

      /**
       * One atomic DML call.
       *
       * Three things here are load bearing and each would be a silent
       * correctness failure if changed:
       *
       * - **`records` is always an array.** jsforce routes an array through
       *   `/composite/sobjects`, which is the atomic path. A single record goes
       *   through the per-record endpoint instead, which is not.
       * - **`allOrNone: true`**, taken from the request, whose type makes any
       *   other value unrepresentable.
       * - **`allowRecursive` is never set.** With it, jsforce silently splits a
       *   request above 200 into several calls — and several all-or-nothing
       *   calls are not one all-or-nothing call. The 200 cap is enforced above,
       *   so this is the second lock on the same door.
       */
      async runDml(request: DmlRequest): Promise<readonly RawDmlResult[]> {
        const records = request.records.map((record) => ({ ...record }));
        const options = { allOrNone: request.allOrNone };

        // Through `unknown` at each call: jsforce's generics are keyed to its
        // own schema types, and this server describes records with plain
        // objects on purpose. The boundary is crossed once, here.
        const raw: unknown = await runOperation(connection, request, records, options);
        return (Array.isArray(raw) ? raw : [raw]) as RawDmlResult[];
      },
    };
  }

  function getConnection(alias: string | undefined): Promise<ResolvedConnection> {
    // Keyed by the requested alias rather than the resolved username, because
    // resolution itself is what we are memoising; two aliases for one org
    // simply share the underlying jsforce connection via @salesforce/core.
    const key = alias ?? '<default>';
    const existing = connections.get(key);
    if (existing !== undefined) return existing;

    const pending = connect(alias).catch((cause: unknown) => {
      // Never cache a failure: the user may authenticate and retry.
      connections.delete(key);
      throw cause;
    });
    connections.set(key, pending);
    return pending;
  }

  /**
   * Opens the write surface for an org.
   *
   * Routed through the same memoised resolution the read path uses, so a
   * validation and the `get_deploy_status` that reports on it are the same
   * session against the same org — and so the production check that already ran
   * against the read connection describes the org being written to.
   */
  async function getWriteConnection(alias: string | undefined): Promise<OrgWriteConnection> {
    const resolved = await getConnection(alias);
    const username = resolved.connection.username;

    const cached = writeConnections.get(username);
    if (cached !== undefined) return cached;

    const raw = rawConnections.get(username);
    if (raw === undefined) {
      throw upstreamError(
        `Opening a write connection to "${resolved.alias}"`,
        new Error('no underlying connection was recorded for this org'),
        `Run \`sf org login web --alias ${resolved.alias}\` and retry.`,
      );
    }

    const write = wrapWriteConnection(raw);
    writeConnections.set(username, write);
    return write;
  }

  return { listAuthorizations, getDefaultTarget, getConnection, getWriteConnection };
}

/**
 * Dispatches one DML operation onto jsforce.
 *
 * A `switch` rather than a lookup table so that the four calls keep their own
 * signatures: `upsert` takes the external id field as a positional argument and
 * `destroy` takes ids rather than records, and a table would have had to erase
 * both differences behind a cast.
 *
 * jsforce's DML generics are keyed to an SObject schema map. Under the default
 * `Schema` every object name is a string and every record is a plain object,
 * which is exactly how this server describes records, so no cast is needed. The
 * result comes back as `unknown` on purpose: the caller re-checks its shape.
 *
 * Not `async`: each branch returns the library's own promise, and a rejection
 * reaches the caller either way.
 */
function runOperation(
  connection: Connection,
  request: DmlRequest,
  records: Record<string, unknown>[],
  options: { allOrNone: true },
): Promise<unknown> {
  const sobject = request.sobject;

  switch (request.operation) {
    case 'insert':
      return connection.create(sobject, records, options);
    case 'update':
      return connection.update(
        sobject,
        records.map((record) => ({ ...record, Id: String(record['Id']) })),
        options,
      );
    case 'delete':
      return connection.destroy(
        sobject,
        records.map((record) => String(record['Id'])),
        options,
      );
    case 'upsert': {
      const externalIdField = request.externalIdField;
      if (externalIdField === undefined) {
        // Unreachable: `validateDml` refuses an upsert without one. Kept because
        // "unreachable" here depends on a check in a different file.
        throw upstreamError(
          'Upserting records',
          new Error('no external id field was supplied'),
          'Pass externalIdField naming an External ID field on the object.',
        );
      }
      return connection.upsert(sobject, records, externalIdField, options);
    }
  }
}

/** Aliases resolve through the state aggregator; a username passes through. */
async function resolveUsername(aliasOrUsername: string): Promise<string> {
  try {
    const state = await StateAggregator.getInstance();
    return state.aliases.getUsername(aliasOrUsername) ?? aliasOrUsername;
  } catch (cause) {
    // If the alias store is unreadable, treat the value as a username. Worst
    // case the connection attempt fails with a clear UPSTREAM_ERROR.
    void cause;
    return aliasOrUsername;
  }
}

/**
 * Narrows a jsforce `Connection` to the read-only surface this server uses.
 *
 * The narrowing is the safety property, not a convenience: nothing above this
 * function can reach `insert`, `update`, `delete` or `sobject`, so §8.3 layer 4
 * ("read tools issue GET /query only") is enforced by the type system rather
 * than by remembering.
 */
function wrapConnection(connection: Connection, username: string): OrgConnection {
  return {
    instanceUrl: connection.instanceUrl,
    username,
    apiVersion: connection.getApiVersion(),

    async query<T>(soql: string): Promise<QueryResult<T>> {
      return toQueryResult<T>(await connection.query(soql));
    },

    async queryMore<T>(nextRecordsUrl: string): Promise<QueryResult<T>> {
      return toQueryResult<T>(await connection.queryMore(nextRecordsUrl));
    },

    async toolingQuery<T>(soql: string): Promise<QueryResult<T>> {
      return toQueryResult<T>(await connection.tooling.query(soql));
    },

    async describeSObject(objectName: string): Promise<DescribeSObjectResult> {
      return (await connection.describe(objectName)) as unknown as DescribeSObjectResult;
    },

    async listMetadata(queries: readonly ListMetadataQuery[]): Promise<readonly FileProperties[]> {
      // jsforce takes the batch as a rest parameter; the caller has already
      // capped it at the Metadata API's limit of three per call.
      const result = await connection.metadata.list([...queries]);
      return (Array.isArray(result) ? result : [result]) as unknown as readonly FileProperties[];
    },

    async retrieveMetadata(input: RetrieveMetadataInput): Promise<RetrieveMetadataResult> {
      const set = new ComponentSet(
        input.components.map((component) => ({
          type: component.type,
          fullName: component.fullName,
        })),
      );
      const retrieve = await set.retrieve({
        usernameOrConnection: connection,
        output: input.targetDir,
        merge: false,
      });
      const result = await retrieve.pollStatus();

      const files: RetrievedFile[] = [];
      const found = new Set<string>();
      for (const component of result.components) {
        for (const path of componentPaths(component)) {
          files.push({
            type: component.type.name,
            fullName: component.fullName,
            path,
            bytes: await fileBytes(path),
          });
        }
        found.add(`${component.type.name}:${component.fullName}`);
      }

      // Components the org did not return are reported rather than inferred from
      // a short `files` array: "you asked for 25 and got 23" is only actionable
      // if the two that are absent are named.
      const missing = input.components
        .filter((component) => !found.has(`${component.type}:${component.fullName}`))
        .map((component) => ({
          type: component.type,
          fullName: component.fullName,
          reason: 'The org did not return this component.',
        }));

      // `readFile` travels with the result so callers never touch `node:fs`
      // themselves — which is what lets a fake provider replay a retrieve with
      // no filesystem at all.
      return { files, missing, readFile: (path) => readFile(path, 'utf8') };
    },

    async limits(): Promise<Readonly<Record<string, OrgLimit>>> {
      return connection.limits();
    },

    async deployStatus(deployId: string): Promise<DeployStatusResult> {
      // `true` asks for the component and test detail; without it the failures
      // this server exists to surface are simply absent from the response.
      return (await connection.metadata.checkDeployStatus(
        deployId,
        true,
      )) as unknown as DeployStatusResult;
    },
  };
}

/** Source and metadata-xml paths of one retrieved component, skipping absent ones. */
function componentPaths(component: unknown): readonly string[] {
  const { xml, content } = component as { xml?: unknown; content?: unknown };
  return [xml, content].filter(
    (path): path is string => typeof path === 'string' && path.length > 0,
  );
}

async function fileBytes(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (cause) {
    // A component the retrieve reported but did not write is reported with a
    // zero size rather than failing the whole call: the other components in the
    // batch are still a useful answer. The cause is bound and deliberately not
    // rethrown, because there is nothing the caller could do differently.
    void cause;
    return 0;
  }
}

/**
 * Shape of a jsforce query response, restated structurally.
 *
 * jsforce constrains its own generic to its `Record` type — an SObject row with
 * an index signature. Our callers describe rows with plain interfaces, which do
 * not satisfy that constraint, so the boundary is crossed exactly once here
 * rather than forcing an index signature onto every row type in the codebase.
 */
interface RawQueryResult {
  done: boolean;
  totalSize: number;
  records: unknown[];
  nextRecordsUrl?: string | undefined;
}

function toQueryResult<T>(result: RawQueryResult): QueryResult<T> {
  return {
    done: result.done,
    totalSize: result.totalSize,
    records: result.records as T[],
    ...(result.nextRecordsUrl === undefined ? {} : { nextRecordsUrl: result.nextRecordsUrl }),
  };
}
