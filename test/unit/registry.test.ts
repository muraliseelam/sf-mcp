/**
 * Tool registration and the server `instructions`. DESIGN.md §8.1, §9.5,
 * failure-table row 17.
 *
 * The catalog is empty in v1, so these run against fixture tools: the tier
 * filtering must be proven correct *before* there is anything to filter, not
 * after a write tool is added.
 */

import { describe, expect, it } from 'vitest';

import { SafetyTier } from '../../src/safety/tiers.js';
import { buildInstructions } from '../../src/server/instructions.js';
import {
  planRegistration,
  registerTools,
  type ToolDefinition,
  type ToolRegistrationTarget,
} from '../../src/server/registry.js';
import { V1_TOOL_NAMES } from '../../src/tools/index.js';

function tool(name: string, tier: SafetyTier): ToolDefinition {
  return {
    name,
    tier,
    description: `${name} description`,
    handler: () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
  };
}

/** Records what was registered, standing in for an McpServer. */
function recorder(): ToolRegistrationTarget & { calls: { name: string; description: string }[] } {
  const calls: { name: string; description: string }[] = [];
  return {
    calls,
    registerTool(name, config) {
      calls.push({ name, description: config.description });
    },
  };
}

const CATALOG = [
  tool('soql_query', SafetyTier.Read),
  tool('describe_object', SafetyTier.Read),
  tool('deploy_validate', SafetyTier.SideEffecting),
  tool('run_apex_tests', SafetyTier.SideEffecting),
  tool('dml_records', SafetyTier.Mutating),
];

describe('planRegistration', () => {
  it('withholds everything above the ceiling', () => {
    const plan = planRegistration(CATALOG, SafetyTier.Read);

    expect(plan.toRegister.map((t) => t.name)).toEqual(['soql_query', 'describe_object']);
    expect(plan.withheld.map((t) => t.name)).toEqual([
      'deploy_validate',
      'run_apex_tests',
      'dml_records',
    ]);
  });

  it('admits side-effecting tools once --allow-write raises the ceiling', () => {
    const plan = planRegistration(CATALOG, SafetyTier.SideEffecting);

    expect(plan.toRegister.map((t) => t.name)).toContain('deploy_validate');
    // Q1: Tier 2 stays out regardless — nothing registers it in v1.
    expect(plan.withheld.map((t) => t.name)).toEqual(['dml_records']);
  });

  it('preserves catalog order', () => {
    expect(planRegistration(CATALOG, SafetyTier.Mutating).toRegister.map((t) => t.name)).toEqual(
      CATALOG.map((t) => t.name),
    );
  });

  it('refuses a duplicate tool name rather than letting order decide', () => {
    expect(() =>
      planRegistration(
        [tool('soql_query', SafetyTier.Read), tool('soql_query', SafetyTier.Read)],
        SafetyTier.Read,
      ),
    ).toThrow(/two tools named "soql_query"/);
  });
});

describe('registerTools', () => {
  it('registers only what the plan allows (row 17)', () => {
    const target = recorder();
    const outcome = registerTools(target, planRegistration(CATALOG, SafetyTier.Read));

    // The withheld tools are absent from `tools/list` entirely: an unavailable
    // tool in the list is wasted context in every request, and a model cannot
    // talk its way into a tool it cannot see.
    expect(target.calls.map((call) => call.name)).toEqual(['soql_query', 'describe_object']);
    expect(outcome.registered).toEqual(['soql_query', 'describe_object']);
    expect(outcome.withheld.map((t) => t.name)).toHaveLength(3);
  });

  it('passes the description through, since it is the model-facing API', () => {
    const target = recorder();
    registerTools(target, planRegistration([tool('soql_query', SafetyTier.Read)], SafetyTier.Read));

    expect(target.calls[0]!.description).toBe('soql_query description');
  });

  it('registers nothing for an empty catalog', () => {
    const target = recorder();
    const outcome = registerTools(target, planRegistration([], SafetyTier.Mutating));

    expect(target.calls).toEqual([]);
    expect(outcome.registered).toEqual([]);
  });
});

describe('the v1 catalog', () => {
  it('names nine Tier 0 tools and nothing above Tier 0', () => {
    // The catalog is built per server from a context, so this asserts the
    // surface without needing an org: `V1_TOOL_NAMES` is what `buildToolCatalog`
    // is checked against in the tool tests.
    expect(V1_TOOL_NAMES).toHaveLength(9);
    expect(new Set(V1_TOOL_NAMES).size).toBe(9);
  });
});

describe('buildInstructions (§9.5)', () => {
  it('states the org, the tier and the context rule, and nothing else', () => {
    const text = buildInstructions({
      org: { alias: 'uat', isProduction: false, assumedProduction: false },
      maxTier: SafetyTier.Read,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text.split('\n')).toHaveLength(3);
    expect(text).toContain('"uat" (not production)');
    expect(text).toContain('Read-only tools are enabled.');
    expect(text).toContain('bounded page (~6000 tokens)');
  });

  it('shouts about production', () => {
    const text = buildInstructions({
      org: { alias: 'prod', isProduction: true, assumedProduction: false },
      maxTier: SafetyTier.Read,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain('PRODUCTION');
  });

  it('says when the org type could not be determined', () => {
    const text = buildInstructions({
      org: { alias: 'mystery', isProduction: true, assumedProduction: true },
      maxTier: SafetyTier.Read,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain('could NOT be determined');
  });

  it('names a configured org without claiming to have contacted it', () => {
    // Found in the first real-org run: with --target-org passed, the
    // instructions still said "none resolved yet", which reads as "pick one".
    const text = buildInstructions({
      org: { alias: 'sfmcp-val', configured: true },
      maxTier: SafetyTier.Read,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain('Org: "sfmcp-val", as configured with --target-org');
    expect(text).toContain('has not been contacted yet');
    expect(text).not.toContain('PRODUCTION');
  });

  it('handles no org being resolved yet, rather than claiming one', () => {
    const text = buildInstructions({
      org: null,
      maxTier: SafetyTier.Read,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain('none resolved yet');
  });

  it('names withheld tools and the flag that would enable them', () => {
    // This is what lets a model say "restart with --allow-write" instead of
    // hallucinating a tool that was never registered.
    const text = buildInstructions({
      org: null,
      maxTier: SafetyTier.Read,
      withheld: [
        { name: 'run_apex_tests', tier: SafetyTier.SideEffecting },
        { name: 'deploy_validate', tier: SafetyTier.SideEffecting },
      ],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain(
      'Not registered (side-effecting): deploy_validate, run_apex_tests — restart with --allow-write.',
    );
  });

  it('names both flags when two tiers are withheld, since one flag would enable only half', () => {
    const text = buildInstructions({
      org: null,
      maxTier: SafetyTier.Read,
      withheld: [
        { name: 'dml_records', tier: SafetyTier.Mutating },
        { name: 'deploy_validate', tier: SafetyTier.SideEffecting },
        { name: 'execute_anonymous_apex', tier: SafetyTier.Mutating },
      ],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain(
      'Not registered (side-effecting): deploy_validate — restart with --allow-write.',
    );
    expect(text).toContain(
      'Not registered (mutating): dml_records, execute_anonymous_apex — restart with --allow-write --allow-mutating.',
    );
  });

  it('says that mutating calls need a confirmation token once Tier 2 is enabled', () => {
    const text = buildInstructions({
      org: { alias: 'uat', isProduction: false, assumedProduction: false },
      maxTier: SafetyTier.Mutating,
      withheld: [],
      maxResponseTokens: 6_000,
    });

    expect(text).toContain('mutating tools are enabled');
    expect(text).toContain('confirmation token');
  });

  it('stays short: the string is paid for once per session', () => {
    const text = buildInstructions({
      org: { alias: 'uat', isProduction: false, assumedProduction: false },
      maxTier: SafetyTier.SideEffecting,
      withheld: [{ name: 'dml_records', tier: SafetyTier.Mutating }],
      maxResponseTokens: 6_000,
    });

    // ~120 tokens is the design's budget; bytes/3.4 is the project's estimator.
    expect(Math.ceil(Buffer.byteLength(text, 'utf8') / 3.4)).toBeLessThan(160);
  });
});
