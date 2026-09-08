/**
 * `describe_object` — Tier 0. DESIGN.md §7.4, §9.2.
 *
 * The 900-field case: the default answer is the object's *shape* — what kind of
 * object it is, what its fields are made of, and the ranked fields a model will
 * actually reference — rather than a schema dump that would end the session.
 *
 * `verbose` plus `fieldFilter` is the escape hatch, and the description points
 * at it, because in practice a model wants three fields out of nine hundred and
 * should be nudged to ask for those three.
 */

import { z } from 'zod';

import { parseCursor, type FieldsCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import {
  matchesFieldFilter,
  normalizeFields,
  rankFields,
  summarizeObject,
  toFieldSummary,
  type FieldSummary,
} from '../salesforce/describe.js';
import type { DescribeFieldResult, DescribeSObjectResult } from '../salesforce/orgProvider.js';
import type { ToolDefinition } from '../server/registry.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { createWriter, defineTool, type ToolContext, pageOutcome } from './runtime.js';

const DESCRIPTION = [
  'Describe an object\u2019s schema: its fields, types and relationships. For the records themselves use soql_query; for Apex, Flows and other metadata use list_metadata.',
  'Consumes one API call.',
  'Returns a bounded page. By default it returns a shape — object facts, a count of fields by type, and a ranked field list (identity and required fields first, audit fields last) with the picklist value COUNT rather than the values.',
  'On a 900-field object, do not page and do not pass verbose. Pass fieldFilter with a substring or a glob (for example "Status" or "*__c") to get the few fields you need; that is one call instead of thirty. Use verbose only for the fields fieldFilter has already narrowed to, since it is what returns picklist values.',
  'An object that does not exist, or that the user cannot see, returns UPSTREAM_ERROR naming it; check the spelling and the API name (custom objects end in __c) rather than retrying.',
].join(' ');

const schema = {
  object: z
    .string()
    .min(1)
    .describe('API name of the object, for example Account or Invoice__c. Case-insensitive.'),
  fieldFilter: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Keep only fields whose API name or label matches. A plain string is a case-insensitive substring; a string containing * or ? is a glob. This is the cheap path — prefer it over paging.',
    ),
  verbose: z
    .boolean()
    .optional()
    .describe(
      'Return the org\u2019s full field records, including picklist values, instead of the ranked summary. Default false. Combine with fieldFilter; verbose without a filter on a large object will be truncated after a handful of fields.',
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function describeObjectTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'describe_object',
    tier: SafetyTier.Read,
    title: 'Describe an object\u2019s schema',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      // Typed as a describe, but it arrives from the network: narrowing through
      // `unknown` is what keeps the hostile-response guard below honest rather
      // than something the compiler quietly proves impossible.
      const raw: unknown = await org.connection.describeSObject(args.object);
      if (typeof raw !== 'object' || raw === null) {
        throw new SfMcpError(
          'UPSTREAM_ERROR',
          `The org returned no describe for "${args.object}".`,
          'Check the object\u2019s API name (custom objects end in __c) and that the user has read access to it.',
        );
      }

      const describe = raw as DescribeSObjectResult;
      const shape = summarizeObject(describe);
      const all = normalizeFields(describe.fields);
      const filtered =
        args.fieldFilter === undefined
          ? all
          : all.filter((field) => matchesFieldFilter(field, args.fieldFilter as string));

      // Ranking is applied after filtering so that a filtered request spends its
      // whole budget on fields the caller asked for, in the order that matters.
      const ranked = rankFields(filtered);
      const start = readCursor(args, org.orgId18, ctx.now());
      const remaining = ranked.slice(start);

      const writer = createWriter<FieldSummary | DescribeFieldResult>(ctx, org.summary);
      const emitted: (FieldSummary | DescribeFieldResult)[] = [];

      for (const field of remaining) {
        const item = args.verbose === true ? field : toFieldSummary(field);
        if (!writer.tryPush(item)) break;
        emitted.push(item);
      }

      if (emitted.length === 0 && remaining.length > 0) {
        throw fieldTooLarge(remaining[0]!.name, args.verbose === true);
      }

      const nextIndex = start + emitted.length;
      const withheld = ranked.length - nextIndex;
      const data = {
        object: shape,
        matchedFieldCount: ranked.length,
        fields: emitted,
        ...(args.fieldFilter === undefined ? {} : { fieldFilter: args.fieldFilter }),
      };

      if (withheld <= 0) {
        return pageOutcome(data, 'fields', null, 1);
      }

      return pageOutcome(
        data,
        'fields',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'field-cap',
          cursor: cursorFor({
            kind: 'fields',
            orgId18: org.orgId18,
            state: { fieldIndex: nextIndex },
            args,
            now: ctx.now(),
          }),
          hint: hintFor(withheld, shape.fieldCount, args.fieldFilter, args.verbose === true),
        }),
        1,
      );
    },
  });
}

/**
 * The advice depends on what the caller already tried.
 *
 * Telling someone who has already filtered to "use fieldFilter" is noise, and a
 * model that is given the same suggestion twice tends to page instead.
 */
function hintFor(
  withheld: number,
  fieldCount: number,
  fieldFilter: string | undefined,
  verbose: boolean,
): string {
  if (fieldFilter === undefined) {
    return `${withheld} of ${fieldCount} fields were withheld to stay within the response budget. Pass fieldFilter with a substring or glob to get the fields you need in one call — that is cheaper and more useful than paging. Fields are ranked, so identity, required and relationship fields are already in what you have; the withheld tail is mostly standard and audit fields.`;
  }
  if (verbose) {
    return `${withheld} fields matching "${fieldFilter}" were withheld: verbose field records are large, mostly because of picklist values. Narrow fieldFilter further, or drop verbose to get the summary for all matches, or pass this cursor.`;
  }
  return `${withheld} fields matching "${fieldFilter}" were withheld to stay within the response budget. Narrow fieldFilter further, or pass this cursor to continue.`;
}

function fieldTooLarge(fieldName: string, verbose: boolean): SfMcpError {
  return new SfMcpError(
    'RESULT_TOO_LARGE',
    `The field "${fieldName}" does not fit in the response budget on its own, so no page can contain it.${verbose ? ' Verbose field records include every picklist value, which is usually the cause.' : ''}`,
    verbose
      ? 'Drop verbose to get the summary, which reports a picklist value count instead of the values.'
      : 'Raise --max-response-tokens, or narrow fieldFilter to a field with a smaller definition.',
  );
}

function readCursor(args: { cursor?: string | undefined }, orgId18: string, now: number): number {
  if (args.cursor === undefined) return 0;
  const state: FieldsCursorState = parseCursor({
    cursor: args.cursor,
    expectedKind: 'fields',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
  return Math.max(0, state.fieldIndex);
}
