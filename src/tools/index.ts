/**
 * The v1 tool catalog. DESIGN.md §9.2, §15 milestone 4.
 *
 * Nine tools, every one Tier 0. The catalog is built from a `ToolContext` rather
 * than being a module-level constant so that nothing about an org, a cache or a
 * clock is ambient — which is what lets a test construct a whole server with a
 * fake org provider and a frozen clock.
 */

import type { ToolDefinition } from '../server/registry.js';
import { describeObjectTool } from './describeObject.js';
import { diffOrgsTool } from './diffOrgs.js';
import { explainFlowTool } from './explainFlow.js';
import { getDeployStatusTool } from './getDeployStatus.js';
import { listApexClassesTool } from './listApexClasses.js';
import { listMetadataTool } from './listMetadata.js';
import { orgLimitsTool } from './orgLimits.js';
import { retrieveMetadataTool } from './retrieveMetadata.js';
import type { ToolContext } from './runtime.js';
import { soqlQueryTool } from './soqlQuery.js';

/** Every Tier 0 tool, in the order §9.2 lists them. */
export function buildToolCatalog(ctx: ToolContext): readonly ToolDefinition[] {
  return [
    soqlQueryTool(ctx),
    describeObjectTool(ctx),
    listMetadataTool(ctx),
    retrieveMetadataTool(ctx),
    diffOrgsTool(ctx),
    listApexClassesTool(ctx),
    explainFlowTool(ctx),
    orgLimitsTool(ctx),
    getDeployStatusTool(ctx),
  ];
}

/** Names in catalog order, so tests can assert the surface without building it. */
export const V1_TOOL_NAMES = [
  'soql_query',
  'describe_object',
  'list_metadata',
  'retrieve_metadata',
  'diff_orgs',
  'list_apex_classes',
  'explain_flow',
  'org_limits',
  'get_deploy_status',
] as const;
