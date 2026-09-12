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
import type { EnqueueApexTestsRequest } from './apexTests.js';
import type { ValidationDeployOptions } from './deployRequest.js';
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
  /**
   * True when the deployment was a validation. Surfaced because a deploy id on
   * its own does not say whether anything was persisted, and that is the first
   * thing a reader needs to know about one.
   */
  checkOnly?: boolean | undefined;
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

// --- The write surface -------------------------------------------------------

/**
 * The org calls that have a side effect. Two of them, both enqueue-only.
 *
 * This is a **separate interface from {@link OrgConnection}, on purpose**, and
 * it is reached through a **separate provider** ({@link WriteOrgProvider}) that
 * is not a member of {@link OrgProvider}. That split is what keeps §8.1's tier
 * boundary a property of the type system rather than of review:
 *
 * - A tool body receives its org as an `OrgSession`, whose `connection` is an
 *   `OrgConnection`. There is no write member on it to reach for.
 * - A tool body receives its context typed `ToolContext`, whose `orgProvider` is
 *   an `OrgProvider`. There is no `getWriteConnection` on it to reach for.
 * - Only `defineWriteTool` takes a `WriteToolContext` and only it puts an
 *   `OrgWriteConnection` into a body's scope, as a parameter that read tool
 *   bodies simply do not have.
 *
 * So a Tier 0 tool cannot acquire a side effect by reaching for one: naming any
 * of this from a file whose context is a `ToolContext` is a compile error.
 *
 * The first two members **enqueue and return**. Neither waits, and neither reads
 * status — status is read back through `OrgConnection`, which is why polling a
 * deploy or a test run needs no write access at all.
 *
 * The last two are the Tier 2 surface and do not enqueue: they apply. They are
 * reachable only from a tool built with `defineConfirmedTool`, which calls them
 * only after a confirmation token has been consumed and matched.
 */
export interface OrgWriteConnection {
  /**
   * Starts a **check-only** Metadata API deploy and returns its id.
   *
   * There is deliberately no sibling that performs a real deploy, and
   * `ValidationDeployOptions.checkOnly` is the literal type `true` — see
   * `deployRequest.ts`. Validation is not a mode of this call; it is the whole
   * of it.
   */
  validateDeploy(input: ValidateDeployInput): Promise<DeployStartResult>;

  /** Enqueues an async Apex test run and returns the `AsyncApexJob` id. */
  enqueueApexTests(input: EnqueueApexTestsRequest): Promise<{ testRunId: string }>;

  /**
   * Compiles and runs an anonymous Apex block, synchronously. Tier 2.
   *
   * Returns whatever the org said, unnormalised — `anonymousApex.ts` is what
   * turns it into an answer, and it is pure and tested against hostile shapes.
   * An adapter that pre-digested this would put untested logic below the seam.
   */
  executeAnonymousApex(input: ExecuteAnonymousInput): Promise<RawExecuteAnonymousResult>;

  /**
   * Applies one **atomic** DML operation to at most 200 records. Tier 2.
   *
   * All-or-nothing is not a request the caller can decline: see
   * {@link DmlRequest}. A partial apply reported as success is the worst thing
   * this server could do to someone's org.
   */
  runDml(request: DmlRequest): Promise<readonly RawDmlResult[]>;
}

// --- Anonymous Apex ----------------------------------------------------------

export interface ExecuteAnonymousInput {
  /** The block to run, exactly as the caller wrote it and the human approved it. */
  apexCode: string;
  /** Whether to ask the org for the debug log. Off unless the caller asked. */
  includeDebugLog: boolean;
}

/**
 * An execute-anonymous response as the org sent it.
 *
 * Every member is optional and `unknown`-ish on purpose: this is the shape we
 * *hope* for, not one we assume. `normalizeExecuteAnonymous` in
 * `anonymousApex.ts` decides what any of it means, and does so against fixtures
 * that include nulls, wrong types and missing fields.
 */
export interface RawExecuteAnonymousResult {
  compiled?: unknown;
  success?: unknown;
  logs?: unknown;
  diagnostic?: unknown;
}

// --- DML ---------------------------------------------------------------------

export const DML_OPERATIONS = ['insert', 'update', 'delete', 'upsert'] as const;
export type DmlOperation = (typeof DML_OPERATIONS)[number];

/**
 * One atomic DML request.
 *
 * `allOrNone` is the literal type `true`, in the same spirit as
 * `ValidationDeployOptions.checkOnly`: no expression in this codebase can build
 * a request that permits a partial apply, because no value of type `false` is
 * assignable to `true`. The adapter must also never enable jsforce's
 * `allowRecursive`, which would split a request into several calls and defeat
 * the atomicity this type is asserting — that is a comment rather than a type,
 * because it is an option we simply never pass.
 */
export interface DmlRequest {
  operation: DmlOperation;
  /** SObject API name, already validated as an identifier. */
  sobject: string;
  /**
   * Records to apply, at most 200 — the sObject Collections API's own atomicity
   * boundary. For `delete` each record carries only `Id`.
   */
  records: readonly Readonly<Record<string, DmlFieldValue>>[];
  /** External id field, for `upsert` only. */
  externalIdField?: string | undefined;
  readonly allOrNone: true;
}

/** Field values this server will send. Primitives only; see `dml.ts`. */
export type DmlFieldValue = string | number | boolean | null;

/**
 * One row of a DML response, as the org sent it.
 *
 * Same reasoning as {@link RawExecuteAnonymousResult}: normalisation is pure and
 * lives above the seam, so it can be tested against a response that is short, is
 * not an array, or has a `success` the org spelled as a string.
 */
export interface RawDmlResult {
  id?: unknown;
  success?: unknown;
  created?: unknown;
  errors?: unknown;
}

export interface ValidateDeployInput {
  /** Absolute, already proven inside `--project-dir` by `resolveInsideProject`. */
  sourcePath: string;
  /** Restricts the validation to these components. Empty means "everything found". */
  include: readonly MetadataComponentRef[];
  options: ValidationDeployOptions;
}

export interface DeployStartResult {
  deployId: string;
  /** Components the source resolved to, so the caller can say what it validated. */
  componentCount: number;
}

/**
 * The write provider.
 *
 * Kept out of {@link OrgProvider} rather than added to it: `ToolContext` carries
 * an `OrgProvider`, so anything on that interface is reachable from every tool
 * body in the server, including the Tier 0 ones.
 */
export interface WriteOrgProvider {
  getWriteConnection(alias: string | undefined): Promise<OrgWriteConnection>;
}

// --- Resolution --------------------------------------------------------------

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
