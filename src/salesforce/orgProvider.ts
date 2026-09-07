/**
 * The single seam between this server and Salesforce. DESIGN.md §3, §5.
 *
 * Everything above this interface is pure and unit-testable with no network.
 * `OrgProvider` is the only thing tests mock; there is no second escape hatch,
 * which is what keeps "no test touches a live org" true by construction rather
 * than by discipline.
 *
 * The concrete implementation is deliberately thin. All of the *decisions* live
 * in `orgResolution.ts` and `orgIdentity.ts`, which are pure; this file is the
 * wiring that fetches their inputs and builds a connection.
 */

import type { OrgIdentity } from '../types.js';
import type { AuthorizedOrg } from './orgResolution.js';

/**
 * The subset of a jsforce `Connection` this server uses.
 *
 * Narrow on purpose: a full `Connection` would let a tool reach anything,
 * including DML, and this type is what makes "read tools issue GET /query only"
 * (§8.3 layer 4) checkable rather than aspirational.
 */
export interface OrgConnection {
  readonly instanceUrl: string;
  readonly username: string;
  readonly apiVersion: string;

  /** REST `GET /query`. Cannot perform DML. */
  query<T>(soql: string): Promise<QueryResult<T>>;
  /** REST `GET /query/{locator}` — continues a `query` via `nextRecordsUrl`. */
  queryMore<T>(nextRecordsUrl: string): Promise<QueryResult<T>>;
  /** Tooling API SOQL, also read-only. */
  toolingQuery<T>(soql: string): Promise<QueryResult<T>>;
}

export interface QueryResult<T> {
  done: boolean;
  totalSize: number;
  records: T[];
  /** Present when `done` is false. */
  nextRecordsUrl?: string;
}

export interface ResolvedConnection {
  connection: OrgConnection;
  identity: OrgIdentity;
  alias: string;
  /** True when the org was chosen because it was the only one authenticated. */
  impliedByOnlyOrg: boolean;
}

export interface OrgProvider {
  /** Everything in the CLI auth store. Read only; never written. */
  listAuthorizations(): Promise<readonly AuthorizedOrg[]>;
  /** `target-org` from the CLI config chain, or `undefined`. */
  getDefaultTarget(): Promise<string | undefined>;
  /**
   * Resolves an alias to a live connection plus its identity.
   *
   * Connections are memoised per username on the provider *instance* — never in
   * module scope — so a session that touches three orgs opens three connections
   * and a second server in the same process shares none of them.
   */
  getConnection(alias: string | undefined): Promise<ResolvedConnection>;
}
