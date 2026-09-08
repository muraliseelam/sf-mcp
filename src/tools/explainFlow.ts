/**
 * `explain_flow` — Tier 0. DESIGN.md §9.2, failure rows 15–16.
 *
 * Flow XML is the worst context offender in the Salesforce metadata surface: a
 * moderately complex flow is tens of thousands of tokens of position data,
 * element ids and connector plumbing, of which the part that answers "what does
 * this flow do" is a few dozen lines.
 *
 * So this tool never returns the XML. It returns a numbered, ordered walk of the
 * flow's steps.
 *
 * Rows 15–16 are the two ways the input goes wrong, and both are handled without
 * lying: malformed XML is rejected naming the position, and an element type this
 * server does not know about is emitted as `Unknown: <type>` rather than
 * dropped. A flow explanation that silently omits a step is worse than one that
 * admits it did not recognise it.
 */

import { join } from 'node:path';

import { z } from 'zod';

import { parseCursor, type StepsCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { explainFlow, type FlowStep } from '../flow/explain.js';
import { parseFlow } from '../flow/parse.js';
import { SafetyTier } from '../safety/tiers.js';
import type { ToolDefinition } from '../server/registry.js';
import { resolveInsideProject } from '../util/paths.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import { RETRIEVE_SUBDIR } from './retrieveMetadata.js';
import {
  createWriter,
  defineTool,
  type OrgSession,
  type ToolContext,
  pageOutcome,
} from './runtime.js';

const DESCRIPTION = [
  'Explain what a Flow does as an ordered, numbered list of steps. Use this instead of retrieve_metadata for a Flow: the XML is mostly canvas coordinates and connector ids, and this returns the logic without them.',
  'Consumes one API call when given flowName, and none when given xml you already have.',
  'Returns one budget-bounded page of steps with meta.truncation stating how many were withheld, plus a count of steps the flow\u2019s start element cannot reach.',
  'Cheaper path: if you already retrieved the flow, pass its XML as `xml` and this makes no API call at all.',
  'Malformed XML is rejected with FLOW_PARSE_FAILED naming where parsing stopped, rather than returning a partial walk. An element type this server does not recognise is reported as "Unknown: <type>" and kept in the sequence, never silently dropped — so a step you do not recognise in the output is a gap in this tool, not in the flow.',
  'Passing neither xml nor flowName, or both, is rejected with INVALID_ARGUMENT.',
].join(' ');

const schema = {
  flowName: z
    .string()
    .min(1)
    .optional()
    .describe(
      'API name of the flow to retrieve and explain, for example "Opportunity_Approval". Mutually exclusive with xml. Costs one API call.',
    ),
  xml: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Flow metadata XML you already have. Mutually exclusive with flowName. Free — no API call is made.',
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

export function explainFlowTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'explain_flow',
    tier: SafetyTier.Read,
    title: 'Explain a Flow as ordered steps',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      const source = await resolveSource(ctx, org, args);
      const graph = parseFlow(source.xml, source.flowName);

      // Every step is generated: the graph is already in memory, the walk is
      // O(nodes), and the response budget — not an arbitrary step cap — is what
      // decides how many are returned. A second cap here would truncate before
      // the budget did and make the cursor unable to reach the rest.
      const explanation = explainFlow(graph, { maxSteps: Math.max(1, graph.nodes.size) });

      const start = readCursor(args, org.orgId18, ctx.now());
      const remaining = explanation.steps.slice(start);

      const writer = createWriter<FlowStep>(ctx, org.summary);
      const emitted: FlowStep[] = [];
      for (const step of remaining) {
        if (!writer.tryPush(step)) break;
        emitted.push(step);
      }

      const nextIndex = start + emitted.length;
      const withheld = explanation.steps.length - nextIndex;
      const data = {
        flowName: explanation.flowName,
        steps: emitted,
        totalSteps: explanation.totalSteps,
        unreachableCount: explanation.unreachableCount,
        retrieved: source.apiCalls > 0,
      };

      if (withheld <= 0) {
        return pageOutcome(data, 'steps', null, source.apiCalls);
      }

      return pageOutcome(
        data,
        'steps',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'token-budget',
          cursor: cursorFor({
            kind: 'steps',
            orgId18: org.orgId18,
            state: { stepIndex: nextIndex },
            args,
            now: ctx.now(),
          }),
          // Steps are in traversal order from `<start>`, so unlike a row list the
          // early ones are the ones that explain the flow. That is worth saying:
          // it is the reason paging on is usually unnecessary.
          hint: `${withheld} of ${explanation.totalSteps} steps were withheld to stay within the response budget. Steps are ordered from the flow\u2019s start element, so what you have is the beginning of the logic rather than an arbitrary slice. Pass this cursor to continue from step ${nextIndex + 1}.`,
        }),
        source.apiCalls,
      );
    },
  });
}

/**
 * Resolves the flow XML from exactly one of the two inputs.
 *
 * Accepting both and preferring one would make the tool's behaviour depend on a
 * precedence rule no caller can see in the schema, so both is an error.
 */
async function resolveSource(
  ctx: ToolContext,
  org: OrgSession,
  args: { flowName?: string | undefined; xml?: string | undefined },
): Promise<{ xml: string; flowName: string; apiCalls: number }> {
  const hasXml = args.xml !== undefined;
  const hasName = args.flowName !== undefined;

  if (hasXml === hasName) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      hasXml
        ? 'explain_flow accepts either xml or flowName, and both were given.'
        : 'explain_flow needs either xml or flowName, and neither was given.',
      'Pass flowName to retrieve the flow from the org, or xml if you already have the flow metadata — passing xml costs no API call.',
    );
  }

  if (args.xml !== undefined) {
    // Named from the flow's own `<fullName>` when it has one; the parser falls
    // back to this label, which is honest about not having been told.
    return { xml: args.xml, flowName: 'provided XML', apiCalls: 0 };
  }

  const flowName = args.flowName as string;
  const targetDir = resolveInsideProject(
    ctx.config.projectDir,
    join(RETRIEVE_SUBDIR, org.summary.alias),
    'the retrieve directory',
  );
  const retrieved = await org.connection.retrieveMetadata({
    components: [{ type: 'Flow', fullName: flowName }],
    targetDir,
  });

  const file = retrieved.files[0];
  if (file === undefined) {
    throw new SfMcpError(
      'NOT_FOUND',
      `Org "${org.summary.alias}" has no Flow named "${flowName}".`,
      'Flow API names are case-sensitive and are not the flow label. Run list_metadata with types ["Flow"] to see the API names this org has.',
    );
  }

  return { xml: await retrieved.readFile(file.path), flowName, apiCalls: 1 };
}

function readCursor(args: { cursor?: string | undefined }, orgId18: string, now: number): number {
  if (args.cursor === undefined) return 0;
  const state: StepsCursorState = parseCursor({
    cursor: args.cursor,
    expectedKind: 'steps',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
  return Math.max(0, state.stepIndex);
}
