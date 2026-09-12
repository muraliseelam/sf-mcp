/**
 * `soql_query` — Tier 0. DESIGN.md §7.3, §8.3, §9.2.
 *
 * The 50,000-row case is what this tool is shaped around. It returns whatever
 * fits, says exactly how much it withheld, and hands back a cursor that resumes
 * from the row after the last one returned — including when the budget stopped
 * it in the middle of an org batch (see `salesforce/query.ts`).
 */

import { z } from 'zod';

import { parseCursor, type SoqlCursorState } from '../context/cursor.js';
import { SafetyTier } from '../safety/tiers.js';
import { runPagedQuery, stripAttributes } from '../salesforce/query.js';
import { DEFAULT_MAX_ROWS, HARD_MAX_ROWS, guardSoql, type Binds } from '../soql/guard.js';
import type { ToolDefinition } from '../server/registry.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { createWriter, defineTool, type ToolContext, pageOutcome } from './runtime.js';

/**
 * The model-facing API (§9.1).
 *
 * The first line is the decision boundary, because "query Salesforce" is
 * precisely the ambiguity that sends a model to the wrong tool: schema questions
 * belong to `describe_object` and Apex/Flow questions to `list_metadata`.
 * Narrowing is named before the cursor is, because paging 50,000 rows to count
 * Californian accounts is the failure mode this tool has to design against.
 */
const DESCRIPTION = [
  'Query records (data) with SOQL. For schema — what fields an object has — use describe_object. For Apex, Flows and other metadata use list_metadata or list_apex_classes.',
  'Consumes one API call per page, and one extra call when resuming a cursor.',
  `Returns at most one budget-bounded page: ${DEFAULT_MAX_ROWS} rows by default, ${HARD_MAX_ROWS} hard maximum, and fewer when the response budget bites first. meta.truncation says exactly how many rows were withheld.`,
  'Before paging, narrow: add a WHERE clause, select fewer fields, or ask the org to do the work with COUNT() or GROUP BY. An aggregate query answers "how many" in one row instead of fifty thousand.',
  'Values must be passed in `binds` as :name placeholders; string concatenation is rejected. INSERT/UPDATE/DELETE/UPSERT/MERGE/UNDELETE and FOR UPDATE are rejected with SOQL_REJECTED naming the token and its position — fix the query rather than retrying it.',
  'If no org is authenticated this returns NO_ORGS_AUTHENTICATED; tell the user to run `sf org login web --alias <name>`.',
].join(' ');

const schema = {
  soql: z
    .string()
    .min(1)
    .describe(
      'A SOQL SELECT statement. Use :name placeholders for every value and pass them in `binds`. Exactly one statement; no comments; no FOR UPDATE.',
    ),
  binds: z
    .record(
      z.string(),
      z.union([
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
      ]),
    )
    .optional()
    .describe(
      'Values for the :name placeholders in `soql`. An array becomes an IN list. A string that is exactly an ISO-8601 date (2026-01-01) or datetime (2026-01-01T00:00:00Z) is written as a SOQL date literal, unquoted, which is what a date or datetime field requires; every other string is quoted. Every placeholder must have a bind and every bind must have a placeholder, or the query is rejected without partial substitution.',
    ),
  maxRows: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      `Row cap for this page. Default ${DEFAULT_MAX_ROWS}, hard ceiling ${HARD_MAX_ROWS}; larger values are clamped, not refused. The response budget often stops the page before this does.`,
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function soqlQueryTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'soql_query',
    tier: SafetyTier.Read,
    title: 'Query records with SOQL',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      const guarded = guardSoql({
        soql: args.soql,
        ...(args.binds === undefined ? {} : { binds: args.binds satisfies Binds }),
        ...(args.maxRows === undefined ? {} : { maxRows: args.maxRows }),
      });

      const resume = readCursor(args, org.orgId18, ctx.now());
      const writer = createWriter<Record<string, unknown>>(ctx, org.summary);

      const page = await runPagedQuery({
        connection: org.connection,
        soql: guarded.query,
        api: 'data',
        maxRows: guarded.maxRows,
        writer,
        project: stripAttributes,
        resume,
      });

      const withheld = Math.max(0, page.totalSize - page.scannedSoFar);
      const data = {
        records: page.rows,
        totalSize: page.totalSize,
        returnedSoFar: page.scannedSoFar,
        // A bare COUNT() comes back from the org as zero records and a
        // totalSize, which reads as "nothing matched" to a model that did not
        // know to look at totalSize. Found in the first real-org run; naming
        // the number is the difference between an answer and a puzzle.
        ...(isBareCount(guarded.query) ? { count: page.totalSize } : {}),
      };

      if (page.nextState === null || withheld === 0) {
        return pageOutcome(data, 'records', null, page.apiCalls);
      }

      const cursor = cursorFor({
        kind: 'soql',
        orgId18: org.orgId18,
        state: page.nextState,
        args,
        now: ctx.now(),
      });

      return pageOutcome(
        data,
        'records',
        truncationNote({
          returned: page.rows.length,
          withheld,
          reason: page.reason === 'row-cap' ? 'row-cap' : 'token-budget',
          cursor,
          hint: hintFor(page.reason, withheld, page.totalSize),
        }),
        page.apiCalls,
      );
    },
  });
}

/**
 * Why the page stopped, and what to do about it.
 *
 * The two reasons need different advice: a row cap was the caller's own choice
 * and raising it is legitimate, while the token budget means the *rows* are too
 * wide and asking for more of them will not help.
 */
function hintFor(
  reason: 'row-cap' | 'token-budget' | null,
  withheld: number,
  totalSize: number,
): string {
  if (reason === 'row-cap') {
    return `${withheld} of ${totalSize} rows were withheld by maxRows. Raise maxRows (ceiling ${HARD_MAX_ROWS}), or pass this cursor to continue. If you only need a count, re-run with SELECT COUNT() instead of paging.`;
  }
  return `${withheld} of ${totalSize} rows were withheld to stay within the response budget. Narrowing is usually the better answer: add a WHERE clause, or select fewer fields — wide rows are what exhausted the budget. Otherwise pass this cursor to fetch the next page.`;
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

/**
 * `SELECT COUNT() FROM ...` with no other projection: the one shape whose whole
 * answer lives in `totalSize`. `COUNT(Id)` and grouped counts return rows and
 * are left alone.
 */
export function isBareCount(soql: string): boolean {
  return /^\s*SELECT\s+COUNT\s*\(\s*\)\s+FROM\s/i.test(soql);
}
