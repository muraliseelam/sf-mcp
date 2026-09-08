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

import { AuthInfo, ConfigAggregator, Connection, StateAggregator } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';

import { upstreamError } from '../errors.js';
import type { OrgIdentity } from '../types.js';
import { resolveOrgIdentity, type OrganizationRow } from './orgIdentity.js';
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
): OrgProvider {
  /**
   * Per-instance, never module scope. A second server in the same process gets
   * its own connections, and nothing survives the provider being discarded.
   */
  const connections = new Map<string, Promise<ResolvedConnection>>();
  const identities = new Map<string, OrgIdentity>();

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

  return {
    listAuthorizations,
    getDefaultTarget,
    getConnection(alias: string | undefined): Promise<ResolvedConnection> {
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
    },
  };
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
