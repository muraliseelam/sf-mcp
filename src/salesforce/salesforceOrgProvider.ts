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

import { AuthInfo, ConfigAggregator, Connection, StateAggregator } from '@salesforce/core';

import { upstreamError } from '../errors.js';
import type { OrgIdentity } from '../types.js';
import { resolveOrgIdentity, type OrganizationRow } from './orgIdentity.js';
import type { OrgConnection, OrgProvider, QueryResult, ResolvedConnection } from './orgProvider.js';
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
  };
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
