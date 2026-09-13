/**
 * Tool descriptions are the API a model reads. §9.1 already checks that each
 * one names a cost, a bound, a cheaper path and a failure. This file checks the
 * other half: that everything a description *names* actually exists.
 *
 * A description that points at `soql_query` when the tool is called
 * `query_records`, or that tells the caller to pass `--allow-writes`, sends a
 * model somewhere that is not there. Nothing else in the suite would notice,
 * because a description is a string and every string type-checks.
 *
 * The rule here is deliberately narrow, so it stays true rather than becoming a
 * spell-checker: every `snake_case` word that looks like a tool name must be a
 * registered tool, and every `--flag` must be one the config parser accepts.
 */

import { describe, expect, it } from 'vitest';

import { parseConfig } from '../../src/config.js';
import { ALL_TOOL_NAMES, buildToolCatalog } from '../../src/tools/index.js';
import { harness } from '../fixtures/harness.js';

const catalog = buildToolCatalog(harness({ argv: ['--allow-write', '--allow-mutating'] }).ctx);
const toolNames = new Set<string>(ALL_TOOL_NAMES);

/**
 * Words in a description that are shaped like a tool name.
 *
 * Two or more lowercase segments joined by underscores. That catches
 * `soql_query` and `describe_object`, and does not catch prose or field names
 * such as `Ext_Id__c`, which carry capitals.
 */
function toolNameCandidates(text: string): string[] {
  return [...new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])];
}

/**
 * Flags a description presents as **this server's own**.
 *
 * Backticked spans that invoke another program are removed first. A
 * description may legitimately say ``run `sf org login web --alias <name>` ``,
 * and `--alias` is that command's flag, not ours — judging it against our
 * parser would fail a description that is correct.
 */
function flagCandidates(text: string): string[] {
  const withoutForeignCommands = text.replace(/`(?:sf|sfdx|npm|npx|node|git)\s[^`]*`/g, ' ');
  return [...new Set(withoutForeignCommands.match(/--[a-z][a-z-]+/g) ?? [])];
}

/**
 * Words that pass the shape test but are prose, a field, or a JSON key rather
 * than a tool. Listed explicitly so a genuinely wrong tool name cannot hide
 * behind a loose pattern.
 */
const NOT_TOOL_NAMES = new Set(['all_or_none', 'check_only', 'external_id', 'record_id', 'sf_mcp']);

/** A flag the parser accepts. Probed rather than duplicated as a list. */
function flagIsAccepted(flag: string): boolean {
  const base = ['--allow-write', '--allow-mutating'];
  for (const argv of [
    [...base, flag],
    [...base, flag, '6000'],
    [...base, flag, 'x'],
  ]) {
    try {
      parseConfig({ argv, env: {}, cwd: '/work' });
      return true;
    } catch (cause) {
      // A value-shaped flag rejects a bad value but not the flag itself. Only
      // "Unknown flag" proves the parser does not know it at all.
      if (!(cause instanceof Error) || !/Unknown flag/.test(cause.message)) return true;
    }
  }
  return false;
}

describe('every tool description', () => {
  it.each(catalog.map((tool) => tool.name))('%s names only tools that exist', (name) => {
    const tool = catalog.find((candidate) => candidate.name === name);
    const named = toolNameCandidates(tool?.description ?? '').filter(
      (word) => !NOT_TOOL_NAMES.has(word),
    );

    for (const word of named) {
      expect(toolNames.has(word), `${name} names "${word}", which is not a registered tool`).toBe(
        true,
      );
    }
  });

  it.each(catalog.map((tool) => tool.name))('%s names only flags the parser accepts', (name) => {
    const tool = catalog.find((candidate) => candidate.name === name);

    for (const flag of flagCandidates(tool?.description ?? '')) {
      expect(flagIsAccepted(flag), `${name} names "${flag}", which the config parser rejects`).toBe(
        true,
      );
    }
  });

  it('never tells a caller to do something no tool offers', () => {
    // The catalog is the whole vocabulary. If a description mentions a tool,
    // that tool must be reachable from the same catalog.
    const mentioned = new Set(
      catalog.flatMap((tool) =>
        toolNameCandidates(tool.description).filter((word) => toolNames.has(word)),
      ),
    );

    expect(mentioned.size).toBeGreaterThan(0);
    for (const word of mentioned) {
      expect(catalog.some((tool) => tool.name === word)).toBe(true);
    }
  });
});
