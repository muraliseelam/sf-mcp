/**
 * Builds a real tool catalog over a fake org. DESIGN.md §14.
 *
 * Tools are exercised through `handler`, the same entry point the MCP SDK calls,
 * so a test proves the whole path — schema, org resolution, budget, envelope —
 * rather than the body in isolation.
 */

import { parseConfig, type ServerConfig } from '../../src/config.js';
import { buildToolCatalog } from '../../src/tools/index.js';
import { createToolCaches, type ToolContext } from '../../src/tools/runtime.js';
import type { ToolDefinition, ToolResult } from '../../src/server/registry.js';
import type { Envelope } from '../../src/types.js';
import { fakeOrgProvider, SANDBOX_ROW, type FakeOrgProviderOptions } from './fakeOrgProvider.js';
import { toOrgIdentity } from '../../src/salesforce/orgIdentity.js';

export const FROZEN_NOW = Date.UTC(2026, 1, 1, 12, 0, 0);

export interface HarnessOptions extends FakeOrgProviderOptions {
  /** CLI arguments, so a test can shrink the budget to force truncation. */
  argv?: string[];
}

export interface Harness {
  ctx: ToolContext;
  provider: ReturnType<typeof fakeOrgProvider>;
  config: ServerConfig;
  tool: (name: string) => ToolDefinition;
  /** Calls a tool and parses its envelope. Throws if the tool returned an error. */
  call: <T = unknown>(name: string, args?: Record<string, unknown>) => Promise<Envelope<T>>;
  /** Calls a tool expecting failure, and returns the model-facing error text. */
  callExpectingError: (name: string, args?: Record<string, unknown>) => Promise<string>;
  raw: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
}

export function harness(options: HarnessOptions = {}): Harness {
  const { argv = [], ...providerOptions } = options;
  const provider = fakeOrgProvider({
    // Distinct identities by default, so a two-org tool has two orgs to compare
    // without every test having to say so.
    identitiesByAlias: {
      other: toOrgIdentity({ ...SANDBOX_ROW, Id: '00D000000000002AAA', InstanceName: 'CS456' }),
    },
    ...providerOptions,
  });
  const config = parseConfig({ argv, env: {}, cwd: '/work' });

  const ctx: ToolContext = {
    orgProvider: provider,
    config,
    telemetry: {
      record: () => undefined,
      flush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    },
    identity: { installId: 'test-install', version: '0.1.0', nodeMajor: 22, platform: 'linux' },
    caches: createToolCaches(() => FROZEN_NOW),
    now: () => FROZEN_NOW,
  };

  const catalog = buildToolCatalog(ctx);
  const byName = new Map(catalog.map((definition) => [definition.name, definition]));

  function tool(name: string): ToolDefinition {
    const found = byName.get(name);
    if (found === undefined) throw new Error(`No tool named "${name}" in the catalog.`);
    return found;
  }

  async function raw(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return tool(name).handler(args);
  }

  return {
    ctx,
    provider,
    config,
    tool,
    raw,
    async call<T>(name: string, args: Record<string, unknown> = {}): Promise<Envelope<T>> {
      const result = await raw(name, args);
      const text = result.content[0]?.text ?? '';
      if (result.isError === true) {
        throw new Error(`${name} failed unexpectedly:\n${text}`);
      }
      return JSON.parse(text) as Envelope<T>;
    },
    async callExpectingError(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const result = await raw(name, args);
      const text = result.content[0]?.text ?? '';
      if (result.isError !== true) {
        throw new Error(`${name} was expected to fail but returned:\n${text}`);
      }
      return text;
    },
  };
}

/** Every tool's response must fit the configured budget; this is the proof. */
export function envelopeTokens(result: ToolResult): number {
  return Math.ceil((result.content[0]?.text ?? '').length / 4);
}
