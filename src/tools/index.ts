/**
 * The v1 tool catalog. DESIGN.md §9.2, §15 milestones 4 and 6.
 *
 * Nine Tier 0 tools and two Tier 1 tools. The catalog is built from a context
 * rather than being a module-level constant so that nothing about an org, a
 * cache or a clock is ambient — which is what lets a test construct a whole
 * server with a fake org provider and a frozen clock.
 *
 * Every tool is built here regardless of the configured tier; building a
 * `ToolDefinition` runs nothing. `planRegistration` then withholds the ones
 * above the ceiling, so a Tier 1 tool is absent from `tools/list` entirely
 * without `--allow-write` (§8.1, row 17).
 *
 * **Note the two parameter types.** The Tier 0 tool factories take a
 * `ToolContext`; the Tier 1 ones take a `WriteToolContext`. One object is passed
 * to all of them, but a Tier 0 factory declares the narrower type and therefore
 * cannot reach `writeProvider` — the tier boundary is checked by the compiler,
 * not by review.
 */

import type { ToolDefinition } from '../server/registry.js';
import { deployValidateTool } from './deployValidate.js';
import { describeObjectTool } from './describeObject.js';
import { dmlRecordsTool } from './dmlRecords.js';
import { diffOrgsTool } from './diffOrgs.js';
import { executeAnonymousApexTool } from './executeAnonymousApex.js';
import { explainFlowTool } from './explainFlow.js';
import { getDeployStatusTool } from './getDeployStatus.js';
import { listApexClassesTool } from './listApexClasses.js';
import { listMetadataTool } from './listMetadata.js';
import { orgLimitsTool } from './orgLimits.js';
import { retrieveMetadataTool } from './retrieveMetadata.js';
import { runApexTestsTool } from './runApexTests.js';
import { soqlQueryTool } from './soqlQuery.js';
import type { WriteToolContext } from './writeRuntime.js';

/** Every tool, Tier 0 first, in the order §9.2 lists them. */
export function buildToolCatalog(ctx: WriteToolContext): readonly ToolDefinition[] {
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
    deployValidateTool(ctx),
    runApexTestsTool(ctx),
    executeAnonymousApexTool(ctx),
    dmlRecordsTool(ctx),
  ];
}

/** Names in catalog order, so tests can assert the surface without building it. */
export const TIER_0_TOOL_NAMES = [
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

/** Registered only under `--allow-write` (§8.1). */
export const TIER_1_TOOL_NAMES = ['deploy_validate', 'run_apex_tests'] as const;

/**
 * Registered only under `--allow-write --allow-mutating`, and every call needs
 * a confirmation token from its own preview (§8.5).
 */
export const TIER_2_TOOL_NAMES = ['execute_anonymous_apex', 'dml_records'] as const;

/**
 * Previously the whole catalog; kept as the Tier 0 list because that is what
 * "the tools a default server registers" means, and several tests assert
 * exactly that.
 */
export const V1_TOOL_NAMES = TIER_0_TOOL_NAMES;

export const ALL_TOOL_NAMES = [
  ...TIER_0_TOOL_NAMES,
  ...TIER_1_TOOL_NAMES,
  ...TIER_2_TOOL_NAMES,
] as const;
