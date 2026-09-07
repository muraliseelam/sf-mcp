/**
 * The MCP `instructions` string. DESIGN.md §9.5.
 *
 * Sent once at initialize and paid for once per session, so it says exactly
 * three things and nothing else:
 *
 *  1. which org is the default, and whether it is production;
 *  2. which tiers are enabled, and the flag that enables the rest;
 *  3. the one-line context rule.
 *
 * Point 2 is what lets a model say *"write tools are off; restart with
 * --allow-write"* instead of hallucinating a tool that was never registered.
 */

import { SafetyTier, flagForTier } from '../safety/tiers.js';

export interface InstructionsInput {
  /** `null` when no org could be resolved at startup — say so rather than lie. */
  org: { alias: string; isProduction: boolean; assumedProduction: boolean } | null;
  maxTier: SafetyTier;
  /** Tools not registered, from the registry's own outcome. */
  withheld: readonly { name: string; tier: SafetyTier }[];
  maxResponseTokens: number;
}

export function buildInstructions(input: InstructionsInput): string {
  return [orgLine(input.org), tierLine(input), contextLine(input.maxResponseTokens)].join('\n');
}

function orgLine(org: InstructionsInput['org']): string {
  if (org === null) {
    return 'Org: none resolved yet. The first tool call will resolve one, or tell you how to authenticate.';
  }
  if (org.assumedProduction) {
    return `Org: "${org.alias}". Its type could NOT be determined, so it is treated as production and write tools are gated accordingly.`;
  }
  return `Org: "${org.alias}" (${org.isProduction ? 'PRODUCTION' : 'not production'}).`;
}

function tierLine(input: InstructionsInput): string {
  const enabled =
    input.maxTier >= SafetyTier.SideEffecting
      ? 'Read and side-effecting tools are enabled.'
      : 'Read-only tools are enabled.';

  if (input.withheld.length === 0) return enabled;

  // Naming the withheld tools is the point: it is the difference between the
  // model telling the user what to do and the model guessing.
  const names = [...input.withheld]
    .map((tool) => tool.name)
    .sort()
    .join(', ');
  const flag = flagForTier(input.withheld[0]!.tier) ?? '--allow-write';
  return `${enabled} Not registered in this session: ${names} — restart the server with ${flag} to enable them.`;
}

function contextLine(maxResponseTokens: number): string {
  return `Every list is one bounded page (~${maxResponseTokens} tokens); narrow your filter before you page, and check meta.truncation on every result.`;
}
