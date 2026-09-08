/**
 * `get_deploy_status` — Tier 0. DESIGN.md §9.2.
 *
 * Designed against a failed deploy with 4,000 component successes and 3 errors.
 * Returned in the Metadata API's own order, the budget goes entirely to the
 * successes and the three lines that answer "why did it fail" never appear.
 *
 * So: failures first, successes as a count, and truncation that can only ever
 * eat the tail of the failure list — never the head.
 */

import { z } from 'zod';

import { estimateTokens } from '../context/budget.js';
import { parseCursor, type MetadataCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import { collectFailures, toDeploySummary, type DeployFailure } from '../salesforce/deploy.js';
import type { DeployStatusResult } from '../salesforce/orgProvider.js';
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
 * Deploy ids are 15 or 18 characters and always start with the `0Af` prefix.
 * Checking here turns a confusing org-side error into a fixable one.
 */
const DEPLOY_ID = /^0Af[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

const DESCRIPTION = [
  'Report the status of a single deployment by id, including why it failed. For the recent deploy history without an id, read the org://deploy-history resource — that is the cheaper way to find the id to pass here.',
  'Consumes one API call.',
  'Returns a budget-bounded page: failures first, component failures before the test failures they usually cause, and successful components as a count rather than a list. If the page is truncated, what was withheld is always the tail of the failure list.',
  'Cheaper path: check meta.truncation before asking for more — a deploy with three errors returns all three in the first page, and paging is only needed for deploys that failed in bulk.',
  'An id that is not a deploy id is rejected with INVALID_ARGUMENT before any call is made; an id the org does not know returns NOT_FOUND naming the org it was looked up in, because the usual cause is the right id against the wrong org.',
].join(' ');

const schema = {
  deployId: z
    .string()
    .min(1)
    .describe(
      'The deployment id, 15 or 18 characters beginning 0Af. From org://deploy-history, or from the output of `sf project deploy start`.',
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function getDeployStatusTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'get_deploy_status',
    tier: SafetyTier.Read,
    title: 'Report deployment status',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      if (!DEPLOY_ID.test(args.deployId)) {
        throw new SfMcpError(
          'INVALID_ARGUMENT',
          `"${args.deployId}" is not a deployment id. Deployment ids are 15 or 18 characters and begin with 0Af.`,
          'Read org://deploy-history for recent deployment ids in this org, or take the id from the output of `sf project deploy start`.',
        );
      }

      // Through `unknown` deliberately: the declared return type is a promise
      // about the API, not about what this particular org actually sent.
      const raw: unknown = await org.connection.deployStatus(args.deployId);
      if (raw === null || typeof raw !== 'object') {
        throw notFound(args.deployId, org.summary.alias);
      }

      const result = raw as DeployStatusResult;
      const summary = toDeploySummary(result, args.deployId);
      const failures = collectFailures(result);
      const start = readCursor(args, org.orgId18, ctx.now());
      const remaining = failures.slice(start);

      // The summary fields sit in `data` alongside the failure page, so they
      // are reserved for here. Without that the runtime's fit-proof would shed
      // trailing failures *after* this tool computed the cursor from the longer
      // page, and the shed failures would be skipped on the next page rather
      // than returned. Same bug the Tier 1 tools reserve against.
      const writer = createWriter<DeployFailure>(
        ctx,
        org.summary,
        estimateTokens({ ...summary, failures: [], failureCount: Number.MAX_SAFE_INTEGER }),
      );
      const emitted: DeployFailure[] = [];
      for (const failure of remaining) {
        if (!writer.tryPush(failure)) break;
        emitted.push(failure);
      }

      const nextIndex = start + emitted.length;
      const withheld = failures.length - nextIndex;
      const data = { ...summary, failures: emitted, failureCount: failures.length };

      if (withheld <= 0) {
        return pageOutcome(data, 'failures', null, 1);
      }

      return pageOutcome(
        data,
        'failures',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'token-budget',
          cursor: cursorFor({
            kind: 'metadata',
            orgId18: org.orgId18,
            state: { typeIndex: 0, itemIndex: nextIndex },
            args,
            now: ctx.now(),
          }),
          hint: `${withheld} of ${failures.length} failures were withheld to stay within the response budget. The ones returned are the component failures, which are usually the cause of the rest — fixing them first often clears the remainder, so re-running the deploy is generally a better next step than paging. Pass this cursor if you do need the tail.`,
        }),
        1,
      );
    },
  });
}

function notFound(deployId: string, alias: string): SfMcpError {
  return new SfMcpError(
    'NOT_FOUND',
    `Org "${alias}" has no deployment with id ${deployId}.`,
    'Deploy ids are per-org, so the usual cause is the right id against the wrong org: check targetOrg. Read org://deploy-history to see the ids this org actually knows about.',
  );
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
