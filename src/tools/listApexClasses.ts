/**
 * `list_apex_classes` — Tier 0. DESIGN.md §7.5, §9.2.
 *
 * A 5,000-class org is the design case. This returns the **index** — name, size,
 * last modified — and never the bodies, because 5,000 Apex bodies is tens of
 * megabytes and a model asking "what classes are there" wants to know where to
 * look next, not to read the library.
 *
 * It uses the Tooling API rather than `listMetadata` because Tooling can filter
 * and sort server-side, so narrowing costs the org one query instead of costing
 * this server a full listing it then throws away.
 */

import { z } from 'zod';

import { parseCursor, type SoqlCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import {
  buildApexClassQuery,
  filterApexClasses,
  isIsoTimestamp,
  toApexClassSummary,
  type ApexClassSummary,
} from '../salesforce/apex.js';
import { runPagedQuery } from '../salesforce/query.js';
import { HARD_MAX_ROWS } from '../soql/guard.js';
import type { ToolDefinition } from '../server/registry.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { createWriter, defineTool, type ToolContext, pageOutcome } from './runtime.js';

/** Default page size. Deliberately below the budget so the budget rarely bites. */
export const DEFAULT_APEX_PAGE = 200;

const DESCRIPTION = [
  'List Apex classes in an org with their names and sizes. To read a class body use retrieve_metadata for the specific class; this tool never returns source, because a 5,000-class org is tens of megabytes of it.',
  'Consumes one API call per page.',
  `Returns at most one budget-bounded page — ${DEFAULT_APEX_PAGE} classes by default, ${HARD_MAX_ROWS} maximum — with meta.truncation stating how many were withheld.`,
  'Cheaper path: pass namePattern or modifiedSince so the org filters instead of paging. A plain substring is pushed into the query as a LIKE; a glob is applied here, so a substring is the cheaper of the two.',
  'includeBodyStats adds length, API version and status at the cost of a wider row, which means fewer classes fit per page — leave it off unless you need those numbers.',
  'An invalid modifiedSince is rejected with INVALID_ARGUMENT naming the expected format rather than being silently ignored.',
].join(' ');

const schema = {
  namePattern: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Keep only classes whose name matches. A plain substring is filtered by the org (cheap); a pattern containing * or ? is treated as a glob and filtered here after fetching.',
    ),
  modifiedSince: z
    .string()
    .min(1)
    .optional()
    .describe(
      'ISO-8601 timestamp, for example 2026-01-31T00:00:00Z. Filtered by the org, so this is the cheapest way to narrow "what changed recently".',
    ),
  includeBodyStats: z
    .boolean()
    .optional()
    .describe(
      'Include length, apiVersion and status. Widens each row and so reduces how many classes fit in a page. Default false.',
    ),
  maxRows: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      `Class cap for this page. Default ${DEFAULT_APEX_PAGE}, ceiling ${HARD_MAX_ROWS}; larger values are clamped rather than refused.`,
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function listApexClassesTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'list_apex_classes',
    tier: SafetyTier.Read,
    title: 'List Apex classes',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      if (args.modifiedSince !== undefined && !isIsoTimestamp(args.modifiedSince)) {
        throw new SfMcpError(
          'INVALID_ARGUMENT',
          `modifiedSince must be an ISO-8601 timestamp; received "${args.modifiedSince}".`,
          'Pass a value such as 2026-01-31T00:00:00Z, or a date such as 2026-01-31 which is read as midnight UTC.',
        );
      }

      const soql = buildApexClassQuery({
        namePattern: args.namePattern,
        modifiedSince: args.modifiedSince,
        includeBodyStats: args.includeBodyStats,
      });

      const maxRows = Math.min(args.maxRows ?? DEFAULT_APEX_PAGE, HARD_MAX_ROWS);
      const resume = readCursor(args, org.orgId18, ctx.now());
      const writer = createWriter<ApexClassSummary>(ctx, org.summary);

      // A glob is applied after the org has returned the row, so it must be
      // applied *inside* the pager: filtering after paging would let excluded
      // rows consume the page's budget and return a short page of matches while
      // reporting the unfiltered total.
      const glob = /[*?]/.test(args.namePattern ?? '') ? args.namePattern : undefined;

      const page = await runPagedQuery<ApexClassSummary>({
        connection: org.connection,
        soql,
        api: 'tooling',
        maxRows,
        writer,
        project: toApexClassSummary,
        ...(glob === undefined
          ? {}
          : { include: (row: ApexClassSummary) => filterApexClasses([row], glob).length === 1 }),
        resume,
      });

      const withheld = Math.max(0, page.totalSize - page.scannedSoFar);
      const data = {
        classes: page.rows,
        totalSize: page.totalSize,
        scannedSoFar: page.scannedSoFar,
        // Stated rather than implied: with a glob, `totalSize` counts classes in
        // the org before filtering and `scannedSoFar` counts how many of them
        // were examined, so a model comparing either to `classes.length` would
        // otherwise conclude rows went missing.
        filteredInMemory: glob !== undefined,
      };

      if (page.nextState === null || withheld === 0) {
        return pageOutcome(data, 'classes', null, page.apiCalls);
      }

      return pageOutcome(
        data,
        'classes',
        truncationNote({
          returned: page.rows.length,
          withheld,
          reason: page.reason === 'row-cap' ? 'row-cap' : 'token-budget',
          cursor: cursorFor({
            kind: 'soql',
            orgId18: org.orgId18,
            state: page.nextState,
            args,
            now: ctx.now(),
          }),
          hint: hintFor(page.reason, withheld, page.totalSize, args.includeBodyStats === true),
        }),
        page.apiCalls,
      );
    },
  });
}

function hintFor(
  reason: 'row-cap' | 'token-budget' | null,
  withheld: number,
  totalSize: number,
  bodyStats: boolean,
): string {
  const narrow =
    'Narrow with namePattern or modifiedSince so the org filters instead of you paging.';
  if (reason === 'row-cap') {
    return `${withheld} of ${totalSize} classes were withheld by maxRows. ${narrow} Otherwise raise maxRows (ceiling ${HARD_MAX_ROWS}) or pass this cursor to continue.`;
  }
  const stats = bodyStats
    ? ' Dropping includeBodyStats narrows each row and fits noticeably more classes per page.'
    : '';
  return `${withheld} of ${totalSize} classes were withheld to stay within the response budget.${stats} ${narrow} Otherwise pass this cursor to continue.`;
}

function readCursor(
  args: { cursor?: string | undefined },
  orgId18: string,
  now: number,
): SoqlCursorState | null {
  if (args.cursor === undefined) return null;
  return parseCursor({
    cursor: args.cursor,
    expectedKind: 'soql',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
}
