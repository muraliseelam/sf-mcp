/**
 * `dml_records` — Tier 2. DESIGN.md §8.5, §9.2.
 *
 * Inserts, updates, deletes or upserts up to 200 records in **one atomic call**.
 *
 * ### The failure this tool is designed against
 *
 * Not "the call fails". A failed DML is fine — the org rejected it and said why.
 * The failure this tool exists to prevent is a **partial apply reported as a
 * success**: forty records changed, one hundred and sixty not, and an answer
 * that says "done". Someone acts on that, and the org is now in a state nobody
 * described.
 *
 * Three things prevent it, and none of them is a comment:
 *
 *  - `DmlRequest.allOrNone` is the literal type `true`. No expression in this
 *    codebase can build a request that permits a partial apply.
 *  - The cap is 200, which is the sObject Collections API's own atomicity
 *    boundary. Above it the request would have to be split, and a split can
 *    leave the earlier chunks applied. So the cap refuses rather than batches.
 *  - `normalizeDmlResults` refuses a response it cannot account for, rather than
 *    reporting the part it understood.
 *
 * ### Why the preview reads the org
 *
 * `Amount: 100 → 500` instead of `Amount = 500`; a missing record caught before
 * a human approves a call that will fail on it; and — because those current
 * values are inside the hashed plan — a record that changes underneath the
 * caller invalidates their confirmation. The last one is free and is the best
 * argument for reading at all.
 */

import { z } from 'zod';

import {
  MAX_DML_RECORDS,
  assertAllPresent,
  buildEffects,
  buildPreviewQuery,
  cascadeChildRelationships,
  indexPreviewRows,
  matchKey,
  nameFieldOf,
  normalizeDmlResults,
  unknownsFor,
  validateDml,
  type CascadeRelationship,
  type DmlFailure,
  type DmlOutcome,
  type OrgRecord,
  type ValidatedDml,
} from '../salesforce/dml.js';
import { DML_OPERATIONS, type DescribeSObjectResult } from '../salesforce/orgProvider.js';
import { isRateLimited } from '../salesforce/polling.js';
import { stripAttributes } from '../salesforce/query.js';
import type { ToolDefinition } from '../server/registry.js';
import { describeCause } from '../errors.js';
import {
  clampNextStep,
  confirmationTokenSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { createWriter, pageOutcome, type OrgSession, type ToolOutcome } from './runtime.js';
import {
  defineConfirmedTool,
  rateLimitExhausted,
  writeDataReserve,
  type WriteOrgSession,
  type WriteToolContext,
} from './writeRuntime.js';

const DESCRIPTION = [
  'Insert, update, delete or upsert Salesforce records. To read records use soql_query; to find out what fields an object has, and which are required, use describe_object first — a DML that fails on a required field costs a whole round trip.',
  `All-or-nothing, in one call, at most ${MAX_DML_RECORDS} records. That cap is the API's own atomicity boundary, not a preference: a larger request would have to be split into calls that could partly succeed, so it is refused instead. For a bulk load use \`sf data import\` or the Bulk API — an agent's context window is the wrong place for one.`,
  'Two-phase: call without confirmationToken to get a plan listing every record and, for update, delete and upsert, what each one is now as well as what it would become. Show that to the user, then call again with the token. Nothing changes on the first call.',
  'The plan is refused rather than shortened if it does not fit the response budget, because a plan with a record missing is not a plan. Send fewer records, or raise --max-response-tokens.',
  'Field values must be primitives. A relationship is set by id, not by a nested object. Update and delete need Id on every record; upsert needs externalIdField and a value for it on every record.',
  `Costs one API call to preview (two for a delete, which also reads the object describe) and one to apply. A production org returns PRODUCTION_WRITE_NOT_ALLOWED unless the server was started with --allow-production-write.`,
].join(' ');

const fieldValue = z
  .union([z.string(), z.number(), z.boolean(), z.null()])
  .describe('A primitive value. Nested objects and arrays are rejected.');

const schema = {
  operation: z
    .enum(DML_OPERATIONS)
    .describe(
      'insert creates records and the org assigns ids. update needs Id on every record. delete needs Id and nothing else. upsert matches on externalIdField and creates what it does not find.',
    ),
  sobject: z
    .string()
    .min(1)
    .describe('SObject API name, for example Account or My_Object__c. Not the label.'),
  records: z
    .array(z.record(z.string(), fieldValue))
    .min(1)
    .describe(
      `The records, at most ${MAX_DML_RECORDS}. Field names are API names. Every record appears individually in the confirmation plan, so keep the batch small enough for a human to read.`,
    ),
  externalIdField: z
    .string()
    .min(1)
    .optional()
    .describe(
      'For upsert only: the External ID field to match on. It should be marked Unique — if two records share a value, this tool refuses rather than guess which one you meant.',
    ),
  confirmationToken: confirmationTokenSchema,
  targetOrg: targetOrgSchema,
};

/** Everything the planning phase resolved, carried into execution. */
interface DmlDraft {
  validated: ValidatedDml;
  /** `null` when the describe that would have answered this failed. */
  cascades: readonly CascadeRelationship[] | null;
  unknowns: readonly string[];
}

export function dmlRecordsTool(ctx: WriteToolContext): ToolDefinition {
  return defineConfirmedTool<typeof schema, DmlDraft>(ctx, {
    name: 'dml_records',
    title: 'Change records (requires confirmation)',
    description: DESCRIPTION,
    schema,

    async plan({ args, org }) {
      // Every check that can be made without the org, first. A bad field name
      // should not cost an API call, and a 201-record batch should be refused
      // before anything is queried.
      const validated = validateDml({
        operation: args.operation,
        sobject: args.sobject,
        records: args.records,
        ...(args.externalIdField === undefined ? {} : { externalIdField: args.externalIdField }),
      });

      const context = await readOrgContext(org, validated);
      const effects = buildEffects({
        validated,
        current: context.current,
        ...(context.nameField === undefined ? {} : { nameField: context.nameField }),
      });

      return {
        kind: 'dml' as const,
        summary: summarize(validated, org.summary.alias, context.current),
        effects,
        // False for all four. An insert can be deleted and an update's previous
        // values are right there in the plan, but neither undoes a trigger, and
        // "reversible" must not read as "safe to try".
        reversible: false,
        draft: {
          validated,
          cascades: context.cascades,
          unknowns: unknownsFor({ operation: validated.operation, cascades: context.cascades }),
        },
        apiCalls: context.apiCalls,
      };
    },

    preview({ plan, draft, apiCalls }) {
      return {
        data: {
          applied: false,
          operation: draft.validated.operation,
          sobject: draft.validated.sobject,
          recordCount: draft.validated.records.length,
          plan,
          unknowns: draft.unknowns,
          nextStep: clampNextStep(
            `Nothing has changed. Show the ${plan.effects.length} listed effect(s) and the unknowns to the user, and only if they approve, call again with the same arguments and this confirmationToken.`,
          ),
        },
        truncation: null,
        apiCalls,
        // No `items`: a plan is refused whole rather than emitted with effects
        // shed. See the runtime's `finalizeEnvelope`.
      };
    },

    async execute({ org, ctx: inner, draft, apiCalls }) {
      const { validated } = draft;
      const raw = await applyDml(org, validated);
      const outcome = normalizeDmlResults(raw, validated.records, validated.operation);

      return buildResult({ outcome, validated, org, ctx: inner, apiCalls: apiCalls + 1 });
    },
  });
}

// --- Planning ----------------------------------------------------------------

interface OrgContext {
  current: ReadonlyMap<string, OrgRecord>;
  nameField: string | undefined;
  cascades: readonly CascadeRelationship[] | null;
  apiCalls: number;
}

/**
 * Reads what the plan needs to be honest: the affected records, and for a
 * delete, the object's describe.
 *
 * An insert reads nothing — the records do not exist, and that is the whole of
 * what a preview can say about them.
 */
async function readOrgContext(org: OrgSession, validated: ValidatedDml): Promise<OrgContext> {
  if (validated.operation === 'insert') {
    return { current: new Map(), nameField: undefined, cascades: null, apiCalls: 0 };
  }

  let apiCalls = 0;
  let describe: DescribeSObjectResult | undefined;
  let cascades: readonly CascadeRelationship[] | null = null;

  if (validated.operation === 'delete') {
    // The describe answers two questions at once: which child relationships
    // cascade, and what to call a record besides its id. Both go in the plan,
    // and a failure here is reported rather than swallowed — see `unknownsFor`.
    const read = await tryDescribe(org, validated.sobject);
    apiCalls += read.apiCalls;
    describe = read.describe;
    if (describe !== undefined) cascades = cascadeChildRelationships(describe);
  }

  const nameField = nameFieldOf(describe);
  const soql = buildPreviewQuery(validated, nameField === undefined ? [] : [nameField]);
  if (soql === null) {
    return { current: new Map(), nameField, cascades, apiCalls };
  }

  const result = await org.connection.query<unknown>(soql);
  apiCalls += 1;
  const rows = (Array.isArray(result.records) ? result.records : []).map(stripAttributes);

  const key = validated.operation === 'upsert' ? (validated.externalIdField as string) : 'Id';
  const current = indexPreviewRows(rows, key, validated.sobject);

  // Only for update and delete. An upsert not finding a record is not an error;
  // it is the "insert" half of upsert, and the plan says so per record.
  if (validated.operation !== 'upsert') {
    assertAllPresent(validated, new Set(current.keys()));
  }

  return { current, nameField, cascades, apiCalls };
}

/**
 * The describe, or nothing.
 *
 * A failed describe does not fail the preview: it is auxiliary detail, and a
 * restricted integration user may not be able to read it. What it must not do is
 * disappear — `unknownsFor` turns a `null` cascade set into an explicit "this
 * could not be determined, do not read it as none".
 */
async function tryDescribe(
  org: OrgSession,
  sobject: string,
): Promise<{ describe: DescribeSObjectResult | undefined; apiCalls: number }> {
  try {
    return { describe: await org.connection.describeSObject(sobject), apiCalls: 1 };
  } catch (cause) {
    // Bound and not rethrown on purpose. The caller reports the gap in the plan;
    // rethrowing would refuse a delete because we could not read a nicety.
    void describeCause(cause);
    return { describe: undefined, apiCalls: 1 };
  }
}

/** One line, and it is part of the hash — so it says the numbers that matter. */
function summarize(
  validated: ValidatedDml,
  alias: string,
  current: ReadonlyMap<string, OrgRecord>,
): string {
  const count = validated.records.length;
  const noun = `${validated.sobject} record${count === 1 ? '' : 's'}`;

  switch (validated.operation) {
    case 'insert':
      return `insert ${count} new ${noun} into "${alias}"`;
    case 'update':
      return `update ${count} existing ${noun} in "${alias}"`;
    case 'delete':
      return `delete ${count} ${noun} from "${alias}"`;
    case 'upsert': {
      const externalIdField = validated.externalIdField ?? 'the external id';
      const existing = validated.externalIds.filter((value) => {
        const key = matchKey(value);
        return key !== undefined && current.has(key);
      }).length;
      return `upsert ${count} ${noun} in "${alias}" on ${externalIdField}: ${existing} match existing records and ${count - existing} would be created`;
    }
  }
}

// --- Execution ---------------------------------------------------------------

/**
 * The one write call.
 *
 * No retry, and the reason is the same as for anonymous Apex: a retried DML may
 * apply twice. `withRateLimitRetry` is right for enqueuing a deploy, which is
 * idempotent until it succeeds; it is wrong here, and a rate limit is reported
 * as itself rather than papered over.
 */
async function applyDml(org: WriteOrgSession, validated: ValidatedDml): Promise<unknown> {
  try {
    return await org.write.runDml({
      operation: validated.operation,
      sobject: validated.sobject,
      records: validated.records,
      ...(validated.externalIdField === undefined
        ? {}
        : { externalIdField: validated.externalIdField }),
      allOrNone: true,
    });
  } catch (cause) {
    if (isRateLimited(cause)) throw rateLimitExhausted(cause, org.headroom);
    throw cause;
  }
}

interface ResultInput {
  outcome: DmlOutcome;
  validated: ValidatedDml;
  org: WriteOrgSession;
  ctx: WriteToolContext;
  apiCalls: number;
}

/**
 * The result of a call that has **already happened**.
 *
 * Two lists could appear here and they are mutually exclusive by construction:
 * the call was all-or-nothing, so a successful one has ids and no failures, and
 * a failed one has failures and no ids. Whichever is present is the page.
 *
 * `nextStep` says "this has already been applied, do not repeat it" on the
 * success path, and it says so *before* either list. That ordering is load
 * bearing: if the runtime's backstop ever had to shed trailing items, the
 * warning is the part that survives.
 */
function buildResult(input: ResultInput): ToolOutcome<Record<string, unknown>> {
  const { outcome, validated } = input;

  const base: Record<string, unknown> = {
    applied: outcome.applied,
    operation: validated.operation,
    sobject: validated.sobject,
    recordCount: validated.records.length,
    ...(outcome.createdCount === undefined ? {} : { createdCount: outcome.createdCount }),
    ...(outcome.rolledBackCount === 0 ? {} : { rolledBackCount: outcome.rolledBackCount }),
    nextStep: clampNextStep(nextStepFor(outcome, validated)),
    ...(input.org.headroomUnavailable === null
      ? {}
      : { apiBudgetUnknown: input.org.headroomUnavailable }),
  };

  return outcome.applied ? withIds(base, outcome, input) : withFailures(base, outcome, input);
}

/**
 * The applied path: the record ids, which for an insert are the only place the
 * caller can learn them.
 */
function withIds(
  base: Record<string, unknown>,
  outcome: DmlOutcome,
  input: ResultInput,
): ToolOutcome<Record<string, unknown>> {
  const writer = createWriter<string>(
    input.ctx,
    input.org.summary,
    writeDataReserve({ ...base, ids: [], idCount: Number.MAX_SAFE_INTEGER }),
  );
  const kept: string[] = [];
  for (const id of outcome.ids) {
    if (!writer.tryPush(id)) break;
    kept.push(id);
  }

  const data = { ...base, ids: kept, idCount: outcome.ids.length };
  const withheld = outcome.ids.length - kept.length;
  if (withheld <= 0) return pageOutcome(data, 'ids', null, input.apiCalls);

  return pageOutcome(
    data,
    'ids',
    truncationNote({
      returned: kept.length,
      withheld,
      reason: 'token-budget',
      // No cursor, and the hint says why in the strongest terms available: the
      // only thing calling this tool again would do is apply the change twice.
      cursor: null,
      hint: `${withheld} of ${outcome.ids.length} record ids did not fit the response budget. The change is already applied — do NOT call this tool again. Find the records with soql_query, or raise --max-response-tokens.`,
    }),
    input.apiCalls,
  );
}

/** The refused path: the org's own objections, cause first. */
function withFailures(
  base: Record<string, unknown>,
  outcome: DmlOutcome,
  input: ResultInput,
): ToolOutcome<Record<string, unknown>> {
  const writer = createWriter<DmlFailure>(
    input.ctx,
    input.org.summary,
    writeDataReserve({ ...base, failures: [], failureCount: Number.MAX_SAFE_INTEGER }),
  );
  const kept: DmlFailure[] = [];
  for (const failure of outcome.failures) {
    if (!writer.tryPush(failure)) break;
    kept.push(failure);
  }

  const data = { ...base, failures: kept, failureCount: outcome.failures.length };
  const withheld = outcome.failures.length - kept.length;
  if (withheld <= 0) return pageOutcome(data, 'failures', null, input.apiCalls);

  return pageOutcome(
    data,
    'failures',
    truncationNote({
      returned: kept.length,
      withheld,
      reason: 'token-budget',
      cursor: null,
      hint: `${withheld} of ${outcome.failures.length} failures did not fit the response budget. Nothing was applied, so fixing the failures shown and confirming a smaller batch is safe. Do not treat the shown failures as the complete list.`,
    }),
    input.apiCalls,
  );
}

function nextStepFor(outcome: DmlOutcome, validated: ValidatedDml): string {
  if (!outcome.applied) {
    return `Nothing was applied — this call is all-or-nothing, so the ${validated.records.length} record(s) are unchanged. Fix the listed failures and confirm again; you will need a fresh confirmationToken, because the arguments have changed.`;
  }
  const what =
    validated.operation === 'delete'
      ? `${validated.records.length} ${validated.sobject} record(s) were deleted and are in the recycle bin`
      : `${validated.records.length} ${validated.sobject} record(s) were ${validated.operation === 'insert' ? 'created' : 'written'}`;
  return `Applied: ${what}. This has already happened — do NOT call this tool again with the same arguments, or it will apply a second time. Triggers and flows may have changed other records; query the org if you need to know what.`;
}
