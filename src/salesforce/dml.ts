/**
 * DML validation, preview and result shaping. DESIGN.md §8.5, §9.2.
 *
 * Everything `dml_records` decides lives here, and all of it is pure. The tool
 * makes at most two org calls (one describe, one query) and one write call; this
 * module decides what to ask for, what the answers mean, and what to refuse.
 *
 * ### Two limits, two different refusals
 *
 *  - **200 records** is the sObject Collections API's own atomicity boundary. At
 *    or below it, one call is all-or-nothing. Above it, the request has to be
 *    split, and a split can leave earlier chunks applied. So the cap is a
 *    refusal, not a batching strategy: a partial DML reported as a success is
 *    the worst thing this tool could do to an org.
 *  - **The response budget** is separate, and is enforced by the runtime rather
 *    than here. A plan that does not fit is refused whole (`RESULT_TOO_LARGE`)
 *    rather than emitted with effects missing, because a plan with an effect
 *    missing is not a plan.
 *
 * ### Why the preview reads the org
 *
 * A preview that only echoed the caller's arguments would say `Amount = 500`. A
 * preview that reads the org says `Amount: 100 → 500`, catches a record that is
 * not there before the whole atomic call fails on it, and — because the current
 * values end up inside the hashed plan — makes a record that changes underneath
 * the caller invalidate their confirmation. The third one is free, and it is the
 * strongest reason to read at all.
 */

import { SfMcpError } from '../errors.js';
import { escapeSoqlString } from '../soql/guard.js';
import type { ChangeEffect } from '../types.js';
import type {
  DescribeSObjectResult,
  DmlFieldValue,
  DmlOperation,
  RawDmlResult,
} from './orgProvider.js';

/**
 * Records applied in one call. See the module comment: this is the API's
 * atomicity boundary, not a taste judgement about response size.
 */
export const MAX_DML_RECORDS = 200;

/** Longest `detail` string on one effect. Bounds the plan; see the module comment. */
export const MAX_EFFECT_DETAIL_CHARS = 300;

/** Longest single field value rendered inside an effect. */
export const MAX_VALUE_CHARS = 80;

/** Missing ids named in a `NOT_FOUND` before the rest become a count. */
export const MAX_NAMED_MISSING = 10;

/**
 * Salesforce API identifier: object and field names.
 *
 * Deliberately strict. These strings are interpolated into SOQL — a field name
 * cannot be passed as a bind — so the only safe posture is to accept nothing
 * that is not plainly an identifier. This covers `Account`, `My_Object__c` and
 * `ns__Thing__c`, and rejects everything with a quote, a space, a dot or a
 * parenthesis in it.
 */
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;

/** A 15- or 18-character Salesforce record id. */
const RECORD_ID = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/;

export type DmlInputRecord = Readonly<Record<string, DmlFieldValue>>;

export interface DmlInput {
  operation: DmlOperation;
  sobject: string;
  records: readonly DmlInputRecord[];
  externalIdField?: string | undefined;
}

/** A request that has passed every check in this module. */
export interface ValidatedDml extends DmlInput {
  /** Every field named across all records, sorted, excluding `Id`. */
  readonly fields: readonly string[];
  /** Record ids, for `update` and `delete`. Empty otherwise. */
  readonly ids: readonly string[];
  /** External id values, for `upsert`. Empty otherwise. */
  readonly externalIds: readonly DmlFieldValue[];
}

// --- Validation --------------------------------------------------------------

/**
 * Checks everything that must be true before a single call reaches the org.
 *
 * Refusing here rather than letting the org refuse is not politeness: the org's
 * error for a bad field name is `INVALID_FIELD` with a SOQL fragment, and the
 * org's error for 201 records is a limit message that says nothing about
 * atomicity. Both are worse than the refusals below at telling a model what to
 * do next.
 *
 * @throws SfMcpError `INVALID_ARGUMENT` naming the offending thing.
 */
export function validateDml(input: DmlInput): ValidatedDml {
  assertIdentifier(input.sobject, 'The object name');

  if (input.records.length === 0) {
    throw invalid(
      'No records were given, so there is nothing to do.',
      'Pass at least one record in `records`.',
    );
  }
  if (input.records.length > MAX_DML_RECORDS) {
    throw invalid(
      `${input.records.length} records were given and the cap is ${MAX_DML_RECORDS}. That cap is the sObject Collections API's own limit for a single all-or-nothing call: a larger request would have to be split into several calls, and a split can leave the earlier ones applied.`,
      `Submit the records in batches of at most ${MAX_DML_RECORDS}, confirming each batch. For a bulk load, use \`sf data import\` or the Bulk API instead — an agent's context window is not the right place for one.`,
    );
  }

  const fields = new Set<string>();
  const ids: string[] = [];
  const externalIds: DmlFieldValue[] = [];

  input.records.forEach((record, index) => {
    validateRecord({ record, index, input, fields, ids, externalIds });
  });

  if (input.operation === 'upsert') {
    const externalIdField = requireExternalIdField(input.externalIdField);
    assertUnique(externalIds.map(String), `the external id "${externalIdField}"`);
  } else if (ids.length > 0) {
    assertUnique(ids, 'Id');
  }

  return {
    ...input,
    fields: [...fields].sort(),
    ids,
    externalIds,
  };
}

function validateRecord(context: {
  record: DmlInputRecord;
  index: number;
  input: DmlInput;
  fields: Set<string>;
  ids: string[];
  externalIds: DmlFieldValue[];
}): void {
  const { record, index, input } = context;
  const where = `records[${index}]`;
  const entries = Object.entries(record);

  if (entries.length === 0) {
    throw invalid(
      `${where} has no fields.`,
      'Give every record at least one field, or remove it from the list.',
    );
  }

  for (const [field, value] of entries) {
    assertIdentifier(field, `${where}: the field name`);
    assertPrimitive(value, `${where}.${field}`);
    if (field !== 'Id') context.fields.add(field);
  }

  switch (input.operation) {
    case 'insert':
      // The org rejects this with `INVALID_FIELD_FOR_INSERT_UPDATE`, which does
      // not explain that an insert is how you *get* an id.
      if ('Id' in record) {
        throw invalid(
          `${where} sets Id, but an insert creates records and the org assigns their ids.`,
          'Remove Id from the record. To change an existing record use operation "update".',
        );
      }
      break;

    case 'update':
      context.ids.push(readId(record, where, 'update'));
      if (entries.length === 1) {
        throw invalid(
          `${where} sets only Id, so this update would change nothing.`,
          'Add the fields you want to change, or remove the record from the list.',
        );
      }
      break;

    case 'delete':
      context.ids.push(readId(record, where, 'delete'));
      if (entries.length > 1) {
        // A field on a delete is either a misunderstanding or a mistake, and
        // silently ignoring it would mean the preview described an operation
        // different from the one the caller wrote.
        throw invalid(
          `${where} sets fields as well as Id, but a delete removes the whole record and cannot apply field values.`,
          'Send only Id for each record being deleted. To change fields instead, use operation "update".',
        );
      }
      break;

    case 'upsert': {
      const externalIdField = requireExternalIdField(input.externalIdField);
      if ('Id' in record) {
        throw invalid(
          `${where} sets Id, but an upsert matches on the external id field "${externalIdField}".`,
          `Remove Id and give every record a value for "${externalIdField}". To change a record you already have the id of, use operation "update".`,
        );
      }
      const external = record[externalIdField];
      if (external === undefined || external === null || external === '') {
        throw invalid(
          `${where} has no value for the external id field "${externalIdField}", so there is nothing to match it on.`,
          `Give every record a non-empty "${externalIdField}", or use operation "insert" if these are all new.`,
        );
      }
      context.externalIds.push(external);
      break;
    }
  }
}

function readId(record: DmlInputRecord, where: string, operation: string): string {
  const id = record['Id'];
  if (typeof id !== 'string' || id.length === 0) {
    throw invalid(
      `${where} has no Id, and an ${operation} needs one to know which record it refers to.`,
      'Give every record an Id. `soql_query` will find the ids for a WHERE clause.',
    );
  }
  if (!RECORD_ID.test(id)) {
    throw invalid(
      `${where}: "${id}" is not a Salesforce record id, which is 15 or 18 alphanumeric characters.`,
      'Check the id. `soql_query` returns ids in their 18-character form.',
    );
  }
  return id;
}

export function assertIdentifier(value: string, what: string): void {
  if (IDENTIFIER.test(value)) return;
  throw invalid(
    `${what} "${value}" is not a Salesforce API name. API names start with a letter and contain only letters, digits and underscores.`,
    'Use the API name, not the label. `describe_object` lists the API name of every field.',
  );
}

/**
 * Rejects anything that is not a primitive.
 *
 * This is the clause that keeps relationship-traversal upserts —
 * `{"Account": {"Ext_Id__c": "x"}}` — out of the tool. That operation's effect
 * is genuinely harder to state honestly in a preview, and the rule this tool
 * lives by is that an operation it cannot describe completely does not run.
 */
function assertPrimitive(value: unknown, where: string): asserts value is DmlFieldValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw invalid(
      `${where} is ${String(value)}, which Salesforce cannot store.`,
      'Give a finite number, or null to clear the field.',
    );
  }
  throw invalid(
    `${where} is ${Array.isArray(value) ? 'an array' : `of type ${typeof value}`}, and this tool accepts only strings, numbers, booleans and null as field values.`,
    'Give a primitive value. Relationship fields are set by id, not by a nested object; look the parent record up first with soql_query.',
  );
}

function requireExternalIdField(field: string | undefined): string {
  if (field === undefined || field.length === 0) {
    throw invalid(
      'An upsert needs externalIdField to say which field identifies a record.',
      'Pass externalIdField naming an External ID field on the object, or use operation "insert" or "update" instead.',
    );
  }
  assertIdentifier(field, 'externalIdField');
  return field;
}

/**
 * Two records matching the same existing row make the preview ambiguous — and
 * the org rejects the call anyway, later and less clearly.
 */
function assertUnique(values: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw invalid(
        `Two records share the same value for ${what} ("${value}"), so it is not clear what the result should be.`,
        'Remove the duplicate, or combine the two records into one.',
      );
    }
    seen.add(value);
  }
}

// --- The preview read --------------------------------------------------------

/**
 * The SOQL that reads the affected records as they are now.
 *
 * Every interpolated name has been through {@link assertIdentifier} and every
 * interpolated value through {@link soqlLiteral}, which uses the same
 * `escapeSoqlString` the SOQL guard uses for binds. There is one implementation
 * of "make this safe to embed" in this codebase and this is it.
 *
 * Returns `null` for `insert`, which has nothing to read: the records do not
 * exist yet, and that is the whole of what the preview can say about them.
 */
export function buildPreviewQuery(
  validated: ValidatedDml,
  extraColumns: readonly string[] = [],
): string | null {
  const { operation, sobject } = validated;
  if (operation === 'insert') return null;

  const columns = new Set<string>(['Id']);
  for (const column of extraColumns) columns.add(column);

  if (operation === 'delete') {
    const list = validated.ids.map((id) => `'${escapeSoqlString(id)}'`).join(', ');
    return `SELECT ${[...columns].join(', ')} FROM ${sobject} WHERE Id IN (${list})`;
  }

  for (const field of validated.fields) columns.add(field);

  if (operation === 'update') {
    const list = validated.ids.map((id) => `'${escapeSoqlString(id)}'`).join(', ');
    return `SELECT ${[...columns].join(', ')} FROM ${sobject} WHERE Id IN (${list})`;
  }

  const externalIdField = requireExternalIdField(validated.externalIdField);
  columns.add(externalIdField);
  const list = validated.externalIds.map(soqlLiteral).join(', ');
  return `SELECT ${[...columns].join(', ')} FROM ${sobject} WHERE ${externalIdField} IN (${list})`;
}

/** A bind value as a SOQL literal. Strings go through the guard's own escaper. */
export function soqlLiteral(value: DmlFieldValue): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `'${escapeSoqlString(value)}'`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export type OrgRecord = Readonly<Record<string, unknown>>;

/**
 * Indexes the preview rows by the key the operation matches on.
 *
 * Rows that lack that key are dropped rather than indexed under `undefined`: a
 * row we cannot identify cannot be matched to an input record, and pretending
 * otherwise would attach one record's current values to another's effect.
 *
 * @throws SfMcpError `INVALID_ARGUMENT` when two rows share a key. For `Id` that
 *         cannot happen; for an upsert's external id it very much can, and it
 *         means the operation has no single well-defined outcome — exactly the
 *         case this tool refuses rather than previews.
 */
export function indexPreviewRows(
  rows: readonly OrgRecord[],
  key: string,
  sobject: string,
): ReadonlyMap<string, OrgRecord> {
  const index = new Map<string, OrgRecord>();
  for (const row of rows) {
    const value = row[key];
    const asKey = matchKey(value);
    if (asKey === undefined) continue;
    if (index.has(asKey)) {
      throw invalid(
        `More than one ${sobject} record has ${key} = ${formatValue(value)}, so an upsert matching on that field has no single outcome and this server cannot say what would happen.`,
        `Use a field marked both External ID and Unique, or look the records up with soql_query and use operation "update" with their ids.`,
      );
    }
    index.set(asKey, row);
  }
  return index;
}

/**
 * The string an input value and an org value are matched on.
 *
 * `undefined` for anything that is not a primitive: an org row whose key is an
 * object cannot correspond to any input record, because inputs are primitives
 * by construction, and `String(object)` would produce a key like
 * `[object Object]` that two unrelated rows could share.
 */
export function matchKey(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/**
 * Refuses when the org did not return a record the caller named.
 *
 * Caught here, at preview, rather than left to the write call: the write is
 * all-or-nothing, so one missing id would fail the whole batch — and it would
 * fail *after* a human had approved it.
 *
 * @throws SfMcpError `NOT_FOUND` naming the missing ids.
 */
export function assertAllPresent(validated: ValidatedDml, found: ReadonlySet<string>): void {
  const missing = validated.ids.filter((id) => !found.has(id));
  if (missing.length === 0) return;

  const named = missing.slice(0, MAX_NAMED_MISSING).join(', ');
  const rest =
    missing.length > MAX_NAMED_MISSING ? ` and ${missing.length - MAX_NAMED_MISSING} more` : '';

  throw new SfMcpError(
    'NOT_FOUND',
    `The org did not return ${missing.length} of the ${validated.ids.length} ${validated.sobject} record(s) named: ${named}${rest}. They may not exist, may already be deleted, or may not be visible to this user. Nothing has been executed.`,
    'Check the ids with soql_query against the same org, then call again with only the records that exist. This call is all-or-nothing, so one missing record would have failed the whole batch.',
  );
}

// --- Effects -----------------------------------------------------------------

export interface EffectsInput {
  validated: ValidatedDml;
  /** Preview rows, keyed by id for update/delete and by external id for upsert. */
  current: ReadonlyMap<string, OrgRecord>;
  /** The object's name field, when a describe supplied one. */
  nameField?: string | undefined;
}

/**
 * One effect per record, never fewer.
 *
 * A plan that summarised — "update 40 Opportunities" — would be a plan a human
 * could approve without knowing what they approved, which is the exact failure
 * two-phase confirmation exists to prevent.
 */
export function buildEffects(input: EffectsInput): ChangeEffect[] {
  const { validated, current } = input;

  switch (validated.operation) {
    case 'insert':
      return validated.records.map((record) => ({
        verb: 'create' as const,
        target: validated.sobject,
        detail: describeFields(record),
      }));

    case 'update':
      return validated.records.map((record) => {
        const id = String(record['Id']);
        return {
          verb: 'update' as const,
          target: `${validated.sobject}:${id}`,
          detail: describeChanges(record, current.get(id)),
        };
      });

    case 'delete':
      return validated.records.map((record) => {
        const id = String(record['Id']);
        const row = current.get(id);
        const name = input.nameField === undefined ? undefined : row?.[input.nameField];
        return {
          verb: 'delete' as const,
          target: `${validated.sobject}:${id}`,
          detail:
            name === undefined || name === null
              ? 'the whole record, plus anything that cascades from it'
              : clamp(
                  `${input.nameField ?? 'Name'} ${formatValue(name)}, and anything that cascades from it`,
                ),
        };
      });

    case 'upsert': {
      const externalIdField = requireExternalIdField(validated.externalIdField);
      return validated.records.map((record) => {
        const key = String(record[externalIdField]);
        const row = current.get(key);
        if (row === undefined) {
          return {
            verb: 'create' as const,
            target: `${validated.sobject} (new)`,
            detail: clamp(
              `no record has ${externalIdField} = ${formatValue(record[externalIdField])}, so this would insert: ${describeFields(record)}`,
            ),
          };
        }
        const rowId = row['Id'];
        return {
          verb: 'update' as const,
          target: `${validated.sobject}:${typeof rowId === 'string' ? rowId : 'unknown'}`,
          detail: clamp(
            `matched on ${externalIdField} = ${formatValue(record[externalIdField])}; ${describeChanges(record, row)}`,
          ),
        };
      });
    }
  }
}

/** `Name="Acme", Amount=500` — what an insert would set. */
function describeFields(record: DmlInputRecord): string {
  const parts = Object.entries(record)
    .filter(([field]) => field !== 'Id')
    .map(([field, value]) => `${field}=${formatValue(value)}`);
  return clamp(parts.join(', '));
}

/**
 * `Amount: 100 → 500` — what an update would change, current value first.
 *
 * A field whose proposed value equals the current one is reported as unchanged
 * rather than omitted: "this update changes nothing" is a thing a human
 * approving a plan should be able to see.
 */
function describeChanges(record: DmlInputRecord, row: OrgRecord | undefined): string {
  const parts = Object.entries(record)
    .filter(([field]) => field !== 'Id')
    .map(([field, proposed]) => {
      if (row === undefined) return `${field} → ${formatValue(proposed)}`;
      const before = row[field];
      const same = formatValue(before) === formatValue(proposed);
      return same
        ? `${field}: ${formatValue(proposed)} (unchanged)`
        : `${field}: ${formatValue(before)} → ${formatValue(proposed)}`;
    });
  return clamp(parts.join('; '));
}

/**
 * A value as it appears in a plan.
 *
 * Strings are quoted so an empty string is visible and so `"500"` is
 * distinguishable from `500` — a distinction that matters when the plan is the
 * thing being approved.
 */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') {
    const text = value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS - 1)}…` : value;
    return JSON.stringify(text);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // A nested value never reaches here from an input record — `assertPrimitive`
  // rejected it — but an *org* row may contain one, and describing its shape
  // beats printing "[object Object]" into a plan a human is about to approve.
  return Array.isArray(value) ? `a list of ${value.length}` : `a ${typeof value} value`;
}

function clamp(text: string): string {
  return text.length > MAX_EFFECT_DETAIL_CHARS
    ? `${text.slice(0, MAX_EFFECT_DETAIL_CHARS - 1)}…`
    : text;
}

// --- What the preview cannot know --------------------------------------------

export interface CascadeRelationship {
  relationshipName: string;
  childSObject: string;
}

/**
 * Child relationships that delete along with the parent.
 *
 * Named relationships, not rows. Enumerating the rows would need a query per
 * relationship and would still be a snapshot, so the honest thing is to say
 * which relationships cascade and that the records under them are not listed.
 *
 * Narrowed defensively: `childRelationships` is typed `readonly unknown[]` at
 * the seam precisely because a describe is a large payload from outside our
 * types, and one malformed entry must not lose the rest.
 */
export function cascadeChildRelationships(
  describe: DescribeSObjectResult | undefined,
): readonly CascadeRelationship[] {
  const raw = describe?.childRelationships;
  if (!Array.isArray(raw)) return [];

  const found: CascadeRelationship[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record['cascadeDelete'] !== true) continue;
    const child = record['childSObject'];
    if (typeof child !== 'string' || child.length === 0) continue;
    const relationship = record['relationshipName'];
    found.push({
      childSObject: child,
      relationshipName:
        typeof relationship === 'string' && relationship.length > 0 ? relationship : child,
    });
  }
  return found;
}

/** The object's name field, when the describe names one. */
export function nameFieldOf(describe: DescribeSObjectResult | undefined): string | undefined {
  for (const field of describe?.fields ?? []) {
    if (field.nameField === true && typeof field.name === 'string') return field.name;
  }
  return undefined;
}

export interface UnknownsInput {
  operation: DmlOperation;
  /** `null` when the describe that would have answered this failed. */
  cascades: readonly CascadeRelationship[] | null;
}

/**
 * What this plan has **not** predicted.
 *
 * Stated rather than implied. A plan that listed only the field changes would
 * read as a complete account of what the call does, and it is not: a trigger can
 * do anything, and this server has no way to know what.
 *
 * The list is deterministic given the operation and the cascade set, which is
 * what lets it sit outside the hashed plan — it carries no information the hash
 * is not already covering.
 */
export function unknownsFor(input: UnknownsInput): readonly string[] {
  const unknowns = [
    'Apex triggers, flows, processes and validation rules that run on this object may change other records, or may reject this call outright. Their effects are not listed here.',
    'Roll-up summary fields, formula fields and sharing rules recalculate as a consequence. Those recalculations are not listed here.',
  ];

  if (input.operation === 'delete') {
    if (input.cascades === null) {
      unknowns.push(
        'This server could not read the object describe, so it could not determine which child records would be cascade-deleted alongside these. There may be some. Do not read this absence as "none".',
      );
    } else if (input.cascades.length === 0) {
      unknowns.push(
        'The object describe reports no child relationships that cascade-delete, so no child records should be removed by this call.',
      );
    } else {
      const named = input.cascades.map((entry) => entry.childSObject).join(', ');
      unknowns.push(
        `Deleting these records cascade-deletes their children in: ${named}. The individual child records are not enumerated — query them first if you need to know how many.`,
      );
    }
    unknowns.push(
      'Deleted records go to the recycle bin and can usually be restored for 15 days. This server never purges.',
    );
  }

  if (input.operation === 'upsert') {
    unknowns.push(
      'Whether each record inserts or updates was determined by reading the org just now. A concurrent change between this preview and your confirmation could flip one, and the confirmation would then be refused rather than applied.',
    );
  }

  return unknowns;
}

// --- Results -----------------------------------------------------------------

export interface DmlFailure {
  /** Position in the submitted `records` array. */
  index: number;
  id?: string;
  statusCode: string;
  message: string;
  fields?: readonly string[];
}

export interface DmlOutcome {
  /** True only when the org confirmed **every** record. */
  applied: boolean;
  /** Ids the org assigned or confirmed, in submission order. */
  ids: readonly string[];
  failures: readonly DmlFailure[];
  /**
   * Records the org reported only as "rolled back because another record
   * failed". A count, not a list: they are the consequence, and the failures
   * above are the cause.
   */
  rolledBackCount: number;
  /** For `upsert`: how many of the applied records were newly created. */
  createdCount?: number;
}

/** The org's own status code for "this one was fine until another one failed". */
const ROLLED_BACK = 'ALL_OR_NONE_OPERATION_ROLLED_BACK';

/**
 * Turns a DML response into an outcome, or refuses to.
 *
 * The refusals matter more than the happy path. A response this server cannot
 * account for must never become a report of success: the org may have applied
 * the records, and telling a caller "nothing happened" when something did is
 * exactly the kind of confidently wrong answer that costs someone a day.
 *
 * @throws SfMcpError `UPSTREAM_ERROR` when the response is not a list, or does
 *         not have one entry per submitted record.
 */
export function normalizeDmlResults(
  raw: unknown,
  submitted: readonly DmlInputRecord[],
  operation: DmlOperation,
): DmlOutcome {
  if (!Array.isArray(raw)) {
    throw new SfMcpError(
      'UPSTREAM_ERROR',
      `The org answered a ${operation} of ${submitted.length} record(s) with ${raw === null ? 'null' : `a value of type ${typeof raw}`} rather than a list of results, so this server cannot tell you what was applied.`,
      'Query the org to see the current state of those records before retrying. Do not assume the call did nothing.',
    );
  }

  if (raw.length !== submitted.length) {
    throw new SfMcpError(
      'UPSTREAM_ERROR',
      `The org returned ${raw.length} result(s) for a ${operation} of ${submitted.length} record(s), so this server cannot say which records were applied.`,
      'Query the org to see the current state of those records before retrying. Do not assume the missing results mean failure.',
    );
  }

  const ids: string[] = [];
  const failures: DmlFailure[] = [];
  let rolledBackCount = 0;
  let createdCount = 0;

  raw.forEach((entry, index) => {
    const result = (typeof entry === 'object' && entry !== null ? entry : {}) as RawDmlResult;
    const succeeded = result.success === true || result.success === 'true';

    if (succeeded) {
      if (typeof result.id === 'string' && result.id.length > 0) ids.push(result.id);
      if (result.created === true || result.created === 'true') createdCount += 1;
      return;
    }

    const errors = readErrors(result.errors, index, submitted, result);
    for (const failure of errors) {
      if (failure.statusCode === ROLLED_BACK) rolledBackCount += 1;
      else failures.push(failure);
    }
    // A record the org marked unsuccessful with no readable error at all still
    // has to appear, or the failure count would understate what went wrong.
    if (errors.length === 0) {
      failures.push({
        index,
        statusCode: 'UNKNOWN',
        message: 'The org reported this record as unsuccessful but gave no reason.',
      });
    }
  });

  const applied = failures.length === 0 && rolledBackCount === 0;

  const outcome: DmlOutcome = { applied, ids, failures, rolledBackCount };
  if (operation === 'upsert' && applied) outcome.createdCount = createdCount;
  return outcome;
}

function readErrors(
  raw: unknown,
  index: number,
  submitted: readonly DmlInputRecord[],
  result: RawDmlResult,
): readonly DmlFailure[] {
  if (!Array.isArray(raw)) return [];

  const failures: DmlFailure[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const error = entry as Record<string, unknown>;
    const statusCode = typeof error['statusCode'] === 'string' ? error['statusCode'] : 'UNKNOWN';
    const message =
      typeof error['message'] === 'string' && error['message'].length > 0
        ? error['message']
        : 'The org gave no message for this failure.';

    const failure: DmlFailure = { index, statusCode, message: clamp(message) };

    // The submitted Id, not the returned one: a failed result has no id, and the
    // caller needs to know *which of their records* the org objected to.
    const submittedId = submitted[index]?.['Id'] ?? result.id;
    if (typeof submittedId === 'string' && submittedId.length > 0) failure.id = submittedId;

    const fields = error['fields'];
    if (Array.isArray(fields)) {
      const named = fields.filter((field): field is string => typeof field === 'string');
      if (named.length > 0) failure.fields = named;
    }
    failures.push(failure);
  }
  return failures;
}

function invalid(message: string, remediation: string): SfMcpError {
  return new SfMcpError('INVALID_ARGUMENT', message, remediation);
}
