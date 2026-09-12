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

import { SafetyTier, flagsForTier, tierName } from '../safety/tiers.js';

/**
 * An org named by `--target-org` that has not been contacted yet.
 *
 * Startup never touches the network, so the most the server can say about a
 * configured org is its alias. Saying that much matters: a model reading "none
 * resolved yet" when the operator passed `--target-org` would reasonably ask
 * which org to use, and there is exactly one answer.
 */
export interface ConfiguredOrg {
  alias: string;
  configured: true;
}

export interface InstructionsInput {
  /**
   * `null` when no org is configured and none has been resolved — say so rather
   * than lie. A {@link ConfiguredOrg} when `--target-org` named one.
   */
  org: { alias: string; isProduction: boolean; assumedProduction: boolean } | ConfiguredOrg | null;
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
  if ('configured' in org) {
    return `Org: "${org.alias}", as configured with --target-org. It has not been contacted yet, so whether it is production is decided on the first tool call.`;
  }
  if (org.assumedProduction) {
    return `Org: "${org.alias}". Its type could NOT be determined, so it is treated as production and write tools are gated accordingly.`;
  }
  return `Org: "${org.alias}" (${org.isProduction ? 'PRODUCTION' : 'not production'}).`;
}

function tierLine(input: InstructionsInput): string {
  const enabled = enabledPhrase(input.maxTier);
  if (input.withheld.length === 0) return enabled;

  // Naming the withheld tools is the point: it is the difference between the
  // model telling the user what to do and the model guessing.
  //
  // Grouped by tier, because with no flags at all *two* tiers are withheld and
  // they need different flags. One sentence naming one flag would be wrong for
  // half the tools it listed.
  const clauses = [SafetyTier.SideEffecting, SafetyTier.Mutating]
    .map((tier) => withheldClause(input.withheld, tier))
    .filter((clause): clause is string => clause !== null);

  return `${enabled} ${clauses.join(' ')}`;
}

function enabledPhrase(maxTier: SafetyTier): string {
  switch (maxTier) {
    case SafetyTier.Read:
      return 'Read-only tools are enabled.';
    case SafetyTier.SideEffecting:
      return 'Read and side-effecting tools are enabled.';
    case SafetyTier.Mutating:
      return 'Read, side-effecting and mutating tools are enabled; every mutating call needs a confirmation token from its own preview.';
  }
}

/** `null` when nothing at this tier was withheld. */
function withheldClause(withheld: InstructionsInput['withheld'], tier: SafetyTier): string | null {
  const names = withheld
    .filter((tool) => tool.tier === tier)
    .map((tool) => tool.name)
    .sort();
  if (names.length === 0) return null;

  // Every flag the tier needs, not just the one that distinguishes it: a model
  // that told the user to pass --allow-mutating alone would be sending them to a
  // server that refuses to start.
  return `Not registered (${tierName(tier)}): ${names.join(', ')} — restart with ${flagsForTier(tier).join(' ')}.`;
}

function contextLine(maxResponseTokens: number): string {
  return `Every list is one bounded page (~${maxResponseTokens} tokens); narrow your filter before you page, and check meta.truncation on every result.`;
}
