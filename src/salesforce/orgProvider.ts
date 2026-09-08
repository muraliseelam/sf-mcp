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
 * (§8.3 layer 4) checkable rather than aspirational. **Every member here is
 * read-only.** There is deliberately no `create`, `update`, `delete`, `deploy`
 * or `sobject` member, so a Tier 0 tool cannot acquire a write side effect by
 * reaching for one — the type system refuses before review has to.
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
  /** REST sObject describe. */
  describeSObject(objectName: string): Promise<DescribeSObjectResult>;
  /** Metadata API `listMetadata`, batched by the caller (§7.5). */
  listMetadata(queries: readonly ListMetadataQuery[]): Promise<readonly FileProperties[]>;
  /** Metadata API retrieve, unpacked to files under `targetDir`. */
  retrieveMetadata(input: RetrieveMetadataInput): Promise<RetrieveMetadataResult>;
  /** REST `/limits`. */
  limits(): Promise<Readonly<Record<string, OrgLimit>>>;
  /** Metadata API `checkDeployStatus`. Reads a deploy; never starts one. */
  deployStatus(deployId: string): Promise<DeployStatusResult>;
}

export interface QueryResult<T> {
  done: boolean;
  totalSize: number;
  records: T[];
  /** Present when `done` is false. */
  nextRecordsUrl?: string;
}

// --- Describe ----------------------------------------------------------------

/**
 * The describe fields this server reads.
 *
 * Restated structurally rather than imported from jsforce so the pure ranking
 * code in `describe.ts` can be tested against plain fixtures, and so a jsforce
 * type change breaks one adapter instead of every test. Every member is optional
 * except `name`, because a hostile or unusual org response is a case we handle
 * rather than a case we assume away.
 */
export interface DescribeFieldResult {
  name: string;
  label?: string | undefined;
  type?: string | undefined;
  length?: number | undefined;
  nillable?: boolean | undefined;
  createable?: boolean | undefined;
  updateable?: boolean | undefined;
  defaultedOnCreate?: boolean | undefined;
  unique?: boolean | undefined;
  externalId?: boolean | undefined;
  custom?: boolean | undefined;
  nameField?: boolean | undefined;
  referenceTo?: readonly string[] | undefined;
  picklistValues?: readonly { value?: string; label?: string; active?: boolean }[] | undefined;
}

export interface DescribeSObjectResult {
  name: string;
  label?: string | undefined;
  custom?: boolean | undefined;
  createable?: boolean | undefined;
  updateable?: boolean | undefined;
  deletable?: boolean | undefined;
  queryable?: boolean | undefined;
  fields?: readonly DescribeFieldResult[] | undefined;
  recordTypeInfos?: readonly unknown[] | undefined;
  childRelationships?: readonly unknown[] | undefined;
}

// --- Metadata ----------------------------------------------------------------

export interface ListMetadataQuery {
  type: string;
  /** Required for folder-based types such as `Report` and `Dashboard`. */
  folder?: string | undefined;
}

/** One row of a `listMetadata` response. */
export interface FileProperties {
  type?: string | undefined;
  fullName?: string | undefined;
  fileName?: string | undefined;
  lastModifiedDate?: string | undefined;
  lastModifiedByName?: string | undefined;
  createdDate?: string | undefined;
  manageableState?: string | undefined;
  namespacePrefix?: string | undefined;
}

export interface MetadataComponentRef {
  type: string;
  fullName: string;
}

export interface RetrieveMetadataInput {
  components: readonly MetadataComponentRef[];
  /**
   * Directory the retrieve unpacks into. Always inside `--project-dir`; the
   * caller has already resolved and checked it (Q5).
   */
  targetDir: string;
}

export interface RetrievedFile {
  type: string;
  fullName: string;
  /** Absolute path on disk, inside `targetDir`. */
  path: string;
  bytes: number;
}

export interface RetrieveMetadataResult {
  files: readonly RetrievedFile[];
  /** Components the org did not return, with the reason it gave. */
  missing: readonly { type: string; fullName: string; reason: string }[];
  /** Reads one retrieved file back. Injected so tests need no filesystem. */
  readFile(path: string): Promise<string>;
}

// --- Limits and deploy -------------------------------------------------------

export interface OrgLimit {
  Max: number;
  Remaining: number;
}

export interface DeployMessage {
  fullName?: string | undefined;
  componentType?: string | undefined;
  fileName?: string | undefined;
  problem?: string | undefined;
  problemType?: string | undefined;
  lineNumber?: number | undefined;
  columnNumber?: number | undefined;
}

export interface DeployTestFailure {
  name?: string | undefined;
  methodName?: string | undefined;
  message?: string | undefined;
  stackTrace?: string | undefined;
}

export interface DeployStatusResult {
  id?: string | undefined;
  status?: string | undefined;
  done?: boolean | undefined;
  success?: boolean | undefined;
  numberComponentsTotal?: number | undefined;
  numberComponentsDeployed?: number | undefined;
  numberComponentErrors?: number | undefined;
  numberTestsTotal?: number | undefined;
  numberTestsCompleted?: number | undefined;
  numberTestErrors?: number | undefined;
  createdDate?: string | undefined;
  completedDate?: string | undefined;
  errorMessage?: string | undefined;
  details?:
    | {
        componentFailures?: readonly DeployMessage[] | undefined;
        componentSuccesses?: readonly DeployMessage[] | undefined;
        runTestResult?: { failures?: readonly DeployTestFailure[] | undefined } | undefined;
      }
    | undefined;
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
