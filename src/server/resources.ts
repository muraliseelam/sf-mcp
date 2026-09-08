/**
 * The three v1 resources. DESIGN.md §10.
 *
 * Resources are the cheap path a tool description points at: they are read by
 * the client without a tool call, so "what are my limits" costs the model no
 * tool-selection turn and costs the org nothing.
 *
 * Every one of them is budget-bounded through the same writer the tools use. A
 * resource is not exempt from §7 just because the model did not ask for it by
 * name — an unbounded `org://coverage` on a 5,000-class org would blow the
 * context window without a single tool call being made.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { BudgetedWriter, estimateTokens } from '../context/budget.js';
import { nearlyExhausted, toLimitSummaries, type LimitSummary } from '../salesforce/limits.js';
import { toCoverageEntries, type CoverageEntry } from '../salesforce/apex.js';
import { resolveSession, toSfMcpError, type ToolContext } from '../tools/runtime.js';

/** Recent deploys returned by `org://deploy-history` (§10). */
export const DEPLOY_HISTORY_LIMIT = 20;

/**
 * Share of the response budget one resource may occupy.
 *
 * A resource is read alongside whatever else the client is doing, so it gets a
 * fraction rather than the whole budget: a resource that consumed the entire
 * window would leave nothing for the answer it was meant to inform.
 */
export const RESOURCE_BUDGET_SHARE = 0.25;

export interface ResourceDefinition {
  name: string;
  uri: string;
  title: string;
  description: string;
  mimeType: string;
  read: (alias?: string) => Promise<string>;
}

export function buildResources(ctx: ToolContext): readonly ResourceDefinition[] {
  // The fail-soft is applied here rather than at registration, so every caller
  // of `read` — the MCP server, a test, a future transport — gets the same
  // actionable text instead of an exception with a stack trace in it.
  return [limitsResource(ctx), deployHistoryResource(ctx), coverageResource(ctx)].map(
    (resource) => ({
      ...resource,
      read: (alias?: string) => readOrExplain(resource, alias),
    }),
  );
}

/** Registers every resource, plus the per-alias template for limits (§10). */
export function registerResources(server: McpServer, ctx: ToolContext): readonly string[] {
  const resources = buildResources(ctx);
  for (const resource of resources) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        title: resource.title,
        description: resource.description,
        mimeType: resource.mimeType,
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: resource.mimeType,
            text: await resource.read(aliasFromUri(uri.href)),
          },
        ],
      }),
    );
  }
  return resources.map((resource) => resource.name);
}

/**
 * A failed resource read returns the explanation as the resource body.
 *
 * Throwing would give the client a transport-level error with a stack trace in
 * it; returning the same `CODE: message / Remediation:` text a tool would
 * produce keeps the failure actionable and keeps the leak closed.
 */
async function readOrExplain(
  resource: ResourceDefinition,
  alias: string | undefined,
): Promise<string> {
  try {
    return await resource.read(alias);
  } catch (cause) {
    const error = toSfMcpError(cause);
    return render({ error: error.code, message: error.message, remediation: error.remediation });
  }
}

function limitsResource(ctx: ToolContext): ResourceDefinition {
  return {
    name: 'org-limits',
    uri: 'org://limits',
    title: 'Org governor limits',
    description:
      'Current governor limits for the default org, most-consumed first. Costs no daily API requests and is cached for 60 seconds. Read this instead of calling org_limits when you only need to look.',
    mimeType: 'application/json',
    read: async (alias) => {
      const org = await resolveSession(ctx, alias);
      const raw = await ctx.caches.limits.getOrLoad(org.summary.alias, () =>
        org.connection.limits(),
      );
      const all = toLimitSummaries(raw);

      return fitAndRender<LimitSummary>(ctx, all, (items, withheld) => ({
        org: org.summary.alias,
        limits: items,
        limitCount: all.length,
        nearlyExhausted: nearlyExhausted(all),
        withheld,
        note:
          withheld === 0
            ? undefined
            : `${withheld} least-consumed limits were withheld to stay within the response budget. Call org_limits with a filter to see a specific one.`,
      }));
    },
  };
}

function deployHistoryResource(ctx: ToolContext): ResourceDefinition {
  return {
    name: 'org-deploy-history',
    uri: 'org://deploy-history',
    title: 'Recent deployments',
    description: `The last ${DEPLOY_HISTORY_LIMIT} deployments to the default org with their ids and outcomes. Cached for 60 seconds. This is where to find the deployId that get_deploy_status needs, and it is cheaper than guessing one.`,
    mimeType: 'application/json',
    read: async (alias) => {
      const org = await resolveSession(ctx, alias);
      const rows = await ctx.caches.resources.getOrLoad(
        `${org.summary.alias}\u0000deploy-history`,
        async () => {
          const result = await org.connection.toolingQuery<DeployRequestRow>(DEPLOY_HISTORY_SOQL);
          return Array.isArray(result.records) ? result.records : [];
        },
      );

      const deploys = (rows as readonly DeployRequestRow[]).map(toDeploySnapshot);
      return fitAndRender(ctx, deploys, (items, withheld) => ({
        org: org.summary.alias,
        deploys: items,
        deployCount: deploys.length,
        withheld,
      }));
    },
  };
}

function coverageResource(ctx: ToolContext): ResourceDefinition {
  return {
    name: 'org-coverage',
    uri: 'org://coverage',
    title: 'Apex code coverage',
    description:
      'Org-wide Apex coverage and per-class coverage, worst-covered first so a truncated list keeps what needs attention. Cached for 60 seconds. Read this rather than querying ApexCodeCoverageAggregate yourself.',
    mimeType: 'application/json',
    read: async (alias) => {
      const org = await resolveSession(ctx, alias);
      const cached = await ctx.caches.resources.getOrLoad(
        `${org.summary.alias}\u0000coverage`,
        async () => {
          const [orgWide, perClass] = await Promise.all([
            org.connection.toolingQuery<{ PercentCovered?: number }>(ORG_WIDE_COVERAGE_SOQL),
            org.connection.toolingQuery<unknown>(CLASS_COVERAGE_SOQL),
          ]);
          const orgWideRow: { PercentCovered?: number } | undefined = orgWide.records[0];
          return {
            orgWidePercent: orgWideRow?.PercentCovered ?? null,
            entries: toCoverageEntries(perClass.records),
          };
        },
      );

      const coverage = cached as {
        orgWidePercent: number | null;
        entries: readonly CoverageEntry[];
      };

      return fitAndRender<CoverageEntry>(ctx, coverage.entries, (items, withheld) => ({
        org: org.summary.alias,
        orgWidePercent: coverage.orgWidePercent,
        classes: items,
        classCount: coverage.entries.length,
        withheld,
        note:
          withheld === 0
            ? undefined
            : `${withheld} better-covered classes were withheld to stay within the response budget. They are the ones least likely to need attention, since the list is worst-first.`,
      }));
    },
  };
}

/**
 * Fills a resource's share of the budget and proves it on the rendered text.
 *
 * The writer's per-item accounting does not know about the JSON scaffolding
 * around the list — the wrapper fields, and the indentation `render` adds — so
 * the writer alone can hand back a page that fits by its own arithmetic and
 * still over-runs on the wire. The loop measures what the client actually
 * receives and drops the tail until that fits.
 *
 * Every list here is sorted so that the tail is the least useful part — least
 * consumed limit, best covered class, oldest deploy — which is what makes
 * dropping it honest rather than arbitrary.
 */
function fitAndRender<T>(
  ctx: ToolContext,
  all: readonly T[],
  compose: (items: readonly T[], withheld: number) => Record<string, unknown>,
): string {
  const maxTokens = resourceBudget(ctx);
  const writer = new BudgetedWriter<T>({ maxTokens });
  const items: T[] = [];
  for (const item of all) {
    if (!writer.tryPush(item)) break;
    items.push(item);
  }

  for (;;) {
    const text = render(compose(items, all.length - items.length));
    if (estimateTokens(text) <= maxTokens || items.length === 0) return text;
    items.pop();
  }
}

/** A resource gets a fraction of the budget; the answer it informs needs the rest. */
function resourceBudget(ctx: ToolContext): number {
  return Math.max(1, Math.floor(ctx.config.maxResponseTokens * RESOURCE_BUDGET_SHARE));
}

function render(value: Record<string, unknown>): string {
  // `undefined` members disappear rather than serialising as null, so a resource
  // with nothing to note carries no empty note field.
  return JSON.stringify(value, null, 2);
}

/**
 * Reads the alias out of an `org://{alias}/...` URI.
 *
 * `org://limits` has no alias — the authority is `limits` — so anything that is
 * not a two-segment form resolves the default org.
 */
function aliasFromUri(href: string): string | undefined {
  const match = /^org:\/\/([^/]+)\/(.+)$/.exec(href);
  return match?.[1];
}

interface DeployRequestRow {
  Id?: string;
  Status?: string;
  StartDate?: string;
  CompletedDate?: string;
  CreatedBy?: { Name?: string } | null;
  NumberComponentErrors?: number;
  NumberTestErrors?: number;
  CheckOnly?: boolean;
}

function toDeploySnapshot(row: DeployRequestRow): Record<string, unknown> {
  return {
    deployId: typeof row.Id === 'string' ? row.Id : 'unknown',
    status: typeof row.Status === 'string' ? row.Status : 'Unknown',
    startDate: row.StartDate ?? null,
    completedDate: row.CompletedDate ?? null,
    createdBy: row.CreatedBy?.Name ?? null,
    componentErrors: numberOr(row.NumberComponentErrors),
    testErrors: numberOr(row.NumberTestErrors),
    // A validation-only deploy that "succeeded" deployed nothing; a model
    // reading this as a release would be wrong.
    validationOnly: row.CheckOnly === true,
  };
}

function numberOr(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

const DEPLOY_HISTORY_SOQL = `SELECT Id, Status, StartDate, CompletedDate, CreatedBy.Name, NumberComponentErrors, NumberTestErrors, CheckOnly FROM DeployRequest ORDER BY CreatedDate DESC LIMIT ${DEPLOY_HISTORY_LIMIT}`;

const ORG_WIDE_COVERAGE_SOQL = 'SELECT PercentCovered FROM ApexOrgWideCoverage';

const CLASS_COVERAGE_SOQL =
  'SELECT ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered FROM ApexCodeCoverageAggregate';
