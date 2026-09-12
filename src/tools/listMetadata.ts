/**
 * `list_metadata` — Tier 0. DESIGN.md §7.5, §9.2.
 *
 * Lists metadata components by type. Designed for orgs with 10,000+ components,
 * which is why the type list is capped and the description pushes `namePattern`
 * and `modifiedSince` ahead of the cursor: walking 10,000 components one page at
 * a time to find one Apex class is the failure mode.
 */

import { z } from 'zod';

import { parseCursor, type MetadataCursorState } from '../context/cursor.js';
import { SafetyTier } from '../safety/tiers.js';
import { SfMcpError } from '../errors.js';
import { filterComponents, parseTimestamp, type ComponentSummary } from '../salesforce/metadata.js';
import type { ToolDefinition } from '../server/registry.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { flattenListings, loadListings } from './metadataListing.js';
import { createWriter, defineTool, type ToolContext, pageOutcome } from './runtime.js';

/** Types per call. Each three types cost one API call; ten is four calls. */
export const MAX_METADATA_TYPES = 10;

const DESCRIPTION = [
  'List metadata components — Apex classes, Flows, custom objects, layouts, permission sets — by type. For records (data) use soql_query; for an object\u2019s fields use describe_object; for Apex classes specifically list_apex_classes is cheaper and returns sizes.',
  'Consumes one API call per three types requested, and caches each type for five minutes, so asking for the same type again in the same session is free.',
  'Returns one budget-bounded page. meta.truncation says how many components were withheld and gives a cursor.',
  'Narrow before you page: namePattern accepts a substring or a glob (for example "Account*"), and modifiedSince accepts an ISO-8601 timestamp so you can ask only for what changed. On a 10,000-component org these turn thirty pages into one.',
  `Ask for at most ${MAX_METADATA_TYPES} types in one call; more than that is refused rather than truncated, because a truncated type list reads as though those types are empty.`,
  'An unknown metadata type returns UPSTREAM_ERROR naming it — check the type\u2019s spelling in the Metadata API (for example ApexClass, not ApexClasses).',
].join(' ');

const schema = {
  types: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_METADATA_TYPES)
    .describe(
      `Metadata API type names, for example ["ApexClass", "Flow"]. At most ${MAX_METADATA_TYPES} per call; each three types cost one API call.`,
    ),
  namePattern: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Keep only components whose fullName matches. A plain string is a case-insensitive substring; a string containing * or ? is a glob. Prefer this over paging.',
    ),
  modifiedSince: z
    .string()
    .min(1)
    .optional()
    .describe(
      'ISO-8601 timestamp, for example 2026-01-31T00:00:00Z. Keeps components modified after it. A component whose modification date the org did not report is kept, not dropped — absence of a date is not evidence of no change.',
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function listMetadataTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'list_metadata',
    tier: SafetyTier.Read,
    title: 'List metadata components',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      // Before any org call: a filter that cannot be read must not become no
      // filter. Seen in the real-org personas: modifiedSince "yesterday" listed
      // every component as though it matched. The pure filter stays lenient
      // (a date the org itself failed to report keeps the component); the
      // caller's own argument is checked here.
      assertTimestamp(args.modifiedSince);
      const load = await loadListings(ctx, org, args.types);
      const all = flattenListings(load, args.types);
      const matching = filterComponents(all, {
        namePattern: args.namePattern,
        modifiedSince: args.modifiedSince,
      });

      const start = readCursor(args, org.orgId18, ctx.now());
      const remaining = matching.slice(start);

      const writer = createWriter<ComponentSummary>(ctx, org.summary);
      const emitted: ComponentSummary[] = [];
      for (const component of remaining) {
        if (!writer.tryPush(component)) break;
        emitted.push(component);
      }

      const nextIndex = start + emitted.length;
      const withheld = matching.length - nextIndex;
      const data = {
        components: emitted,
        matchedCount: matching.length,
        listedCount: all.length,
        types: args.types,
      };

      if (withheld <= 0) {
        return pageOutcome(data, 'components', null, load.apiCalls);
      }

      return pageOutcome(
        data,
        'components',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'component-cap',
          cursor: cursorFor({
            kind: 'metadata',
            orgId18: org.orgId18,
            // `typeIndex` is unused by this tool: the types are flattened into
            // one ordered list, so a single index resumes the walk exactly.
            state: { typeIndex: 0, itemIndex: nextIndex },
            args,
            now: ctx.now(),
          }),
          hint: hintFor(withheld, matching.length, args.namePattern, args.modifiedSince),
        }),
        load.apiCalls,
      );
    },
  });
}

function hintFor(
  withheld: number,
  matched: number,
  namePattern: string | undefined,
  modifiedSince: string | undefined,
): string {
  const narrowings: string[] = [];
  if (namePattern === undefined) narrowings.push('namePattern (a substring or a glob)');
  if (modifiedSince === undefined) narrowings.push('modifiedSince (an ISO-8601 timestamp)');

  const advice =
    narrowings.length > 0
      ? `Narrow with ${narrowings.join(' or ')} rather than paging — the listing is already cached, so a narrower call costs no API calls.`
      : 'Tighten namePattern or modifiedSince further, or ask for fewer types in one call.';

  return `${withheld} of ${matched} matching components were withheld to stay within the response budget. ${advice} Otherwise pass this cursor to continue.`;
}

function readCursor(args: { cursor?: string | undefined }, orgId18: string, now: number): number {
  if (args.cursor === undefined) return 0;
  const state: MetadataCursorState = parseCursor({
    cursor: args.cursor,
    expectedKind: 'metadata',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
  return Math.max(0, state.itemIndex);
}

/** @throws SfMcpError `INVALID_ARGUMENT` for a modifiedSince that is not a timestamp. */
function assertTimestamp(modifiedSince: string | undefined): void {
  if (modifiedSince === undefined || parseTimestamp(modifiedSince) !== null) return;
  throw new SfMcpError(
    'INVALID_ARGUMENT',
    `modifiedSince "${modifiedSince}" is not an ISO-8601 timestamp, so it cannot be used as a filter. It was refused rather than ignored, because ignoring it would list every component as though it matched.`,
    'Pass modifiedSince as an ISO-8601 timestamp, for example 2026-01-31T00:00:00Z, or drop it.',
  );
}
