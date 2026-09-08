/**
 * Tool registration and tier filtering. DESIGN.md §8.1.
 *
 * A tool above the enabled tier is **not registered at all** — it never appears
 * in `tools/list`. Two reasons, both load-bearing:
 *
 *  - an unavailable tool in the list is wasted context in *every* request, and
 *  - a model that cannot see a tool cannot try to talk its way into it.
 *
 * What it does *not* do is leave the model guessing: the omission is stated in
 * the server `instructions` (§9.5), so the model can say "write tools are off;
 * restart with --allow-write" rather than inventing a tool that is not there.
 */

import type { ZodRawShape } from 'zod';

import { isTierEnabled, type SafetyTier } from '../safety/tiers.js';

/**
 * Minimal shape of the MCP server's registration method.
 *
 * Declared here rather than importing the SDK's concrete type so the registry is
 * testable with a plain recording object, and so an SDK signature change breaks
 * one adapter instead of every test.
 */
export interface ToolRegistrationTarget {
  registerTool(
    name: string,
    config: { title?: string; description: string; inputSchema?: ZodRawShape },
    handler: ToolHandler,
  ): void;
}

/** MCP tool handler. Args are validated against the schema before it is called. */
export type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult> | ToolResult;

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  /**
   * The MCP result type is open — clients may carry extra members such as
   * `_meta`. The index signature is what makes this assignable to the SDK's own
   * result type; without it `registerTool` rejects every handler we write.
   */
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  tier: SafetyTier;
  title?: string;
  /**
   * The model-facing description. This is the API, not documentation — see
   * §9.1. It is reviewed like code and asserted against a checklist by test.
   */
  description: string;
  inputSchema?: ZodRawShape;
  handler: ToolHandler;
}

export interface RegistrationOutcome {
  registered: readonly string[];
  /** Names withheld, with the tier that would enable each. */
  withheld: readonly { name: string; tier: SafetyTier }[];
}

export interface RegistrationPlan {
  /** Tools at or below the enabled tier, in catalog order. */
  toRegister: readonly ToolDefinition[];
  /** Names withheld, with the tier that would enable each. */
  withheld: readonly { name: string; tier: SafetyTier }[];
}

/**
 * Decides what will be registered, without registering anything.
 *
 * Separate from the act because `instructions` must name the withheld tools and
 * is needed at server *construction*, before any tool can be registered.
 * Deriving both from one plan is what stops the instruction text and the actual
 * tool list from drifting apart.
 */
export function planRegistration(
  catalog: readonly ToolDefinition[],
  maxTier: SafetyTier,
): RegistrationPlan {
  assertUniqueNames(catalog);

  const toRegister: ToolDefinition[] = [];
  const withheld: { name: string; tier: SafetyTier }[] = [];

  for (const tool of catalog) {
    if (isTierEnabled(tool.tier, maxTier)) {
      toRegister.push(tool);
    } else {
      withheld.push({ name: tool.name, tier: tool.tier });
    }
  }

  return { toRegister, withheld };
}

/** Applies a plan to a server. */
export function registerTools(
  target: ToolRegistrationTarget,
  plan: RegistrationPlan,
): RegistrationOutcome {
  const registered: string[] = [];

  for (const tool of plan.toRegister) {
    target.registerTool(
      tool.name,
      {
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.description,
        ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
      },
      tool.handler,
    );
    registered.push(tool.name);
  }

  return { registered, withheld: plan.withheld };
}

/**
 * A duplicate name would silently shadow one tool with another, and which one
 * won would depend on catalog order. Fail loudly at startup instead.
 */
function assertUniqueNames(catalog: readonly ToolDefinition[]): void {
  const seen = new Set<string>();
  for (const tool of catalog) {
    if (seen.has(tool.name)) {
      throw new Error(
        `Tool catalog contains two tools named "${tool.name}". Names must be unique, or registration order would decide which one the model can call.`,
      );
    }
    seen.add(tool.name);
  }
}

/**
 * The catalog is built per server from a `ToolContext` — see `tools/index.ts`.
 *
 * It is not a module-level constant because every tool closes over an org
 * provider, caches and a clock, and a constant would have to reach for those
 * from module scope. `registerTools` above stays pure over whatever catalog it
 * is handed, which is what lets tier filtering be tested against fixture
 * catalogs rather than against nine real tools.
 */
