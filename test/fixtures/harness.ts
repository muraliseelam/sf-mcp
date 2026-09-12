/**
 * Builds a real tool catalog over a fake org. DESIGN.md §14.
 *
 * Tools are exercised through `handler`, the same entry point the MCP SDK calls,
 * so a test proves the whole path — schema, org resolution, budget, envelope —
 * rather than the body in isolation.
 */

import { parseConfig, type ServerConfig } from '../../src/config.js';
import { ConfirmationRegistry } from '../../src/safety/writeGate.js';
import { estimateTokensOfJson } from '../../src/context/budget.js';
import { buildToolCatalog } from '../../src/tools/index.js';
import { createToolCaches } from '../../src/tools/runtime.js';
import type { WriteToolContext } from '../../src/tools/writeRuntime.js';
import type { ToolDefinition, ToolResult } from '../../src/server/registry.js';
import type { Envelope } from '../../src/types.js';
import { fakeOrgProvider, SANDBOX_ROW, type FakeOrgProviderOptions } from './fakeOrgProvider.js';
import { toOrgIdentity } from '../../src/salesforce/orgIdentity.js';

export const FROZEN_NOW = Date.UTC(2026, 1, 1, 12, 0, 0);

export interface HarnessOptions extends FakeOrgProviderOptions {
  /** CLI arguments, so a test can shrink the budget to force truncation. */
  argv?: string[];
  /** Overridable so a test can make two harnesses agree, or disagree, on it. */
  processNonce?: string;
}

/**
 * A clock that only moves when something sleeps on it.
 *
 * This is what makes the polling tests honest *and* instant: a two-minute
 * backoff curve is walked in microseconds, and `delays` records the exact
 * sequence, so a test asserts the curve rather than trusting it. Nothing in the
 * suite may wait on a real timer — a test that did would be slow and would still
 * not prove the delays were the ones intended.
 */
export interface VirtualClock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Every sleep requested, in order, in milliseconds. */
  delays: number[];
  /** Advances the clock without sleeping, for setting up a deadline. */
  advance: (ms: number) => void;
}

export function virtualClock(startAt = FROZEN_NOW): VirtualClock {
  let current = startAt;
  const delays: number[] = [];
  return {
    now: () => current,
    sleep: (ms) => {
      delays.push(ms);
      current += ms;
      return Promise.resolve();
    },
    delays,
    advance: (ms) => {
      current += ms;
    },
  };
}

export interface Harness {
  ctx: WriteToolContext;
  provider: ReturnType<typeof fakeOrgProvider>;
  config: ServerConfig;
  clock: VirtualClock;
  tool: (name: string) => ToolDefinition;
  /** Calls a tool and parses its envelope. Throws if the tool returned an error. */
  call: <T = unknown>(name: string, args?: Record<string, unknown>) => Promise<Envelope<T>>;
  /** Calls a tool expecting failure, and returns the model-facing error text. */
  callExpectingError: (name: string, args?: Record<string, unknown>) => Promise<string>;
  raw: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
}

export function harness(options: HarnessOptions = {}): Harness {
  const { argv = [], processNonce, ...providerOptions } = options;
  const provider = fakeOrgProvider({
    // Distinct identities by default, so a two-org tool has two orgs to compare
    // without every test having to say so.
    identitiesByAlias: {
      other: toOrgIdentity({ ...SANDBOX_ROW, Id: '00D000000000002AAA', InstanceName: 'CS456' }),
    },
    ...providerOptions,
  });
  const config = parseConfig({ argv, env: {}, cwd: '/work' });
  const clock = virtualClock();

  const ctx: WriteToolContext = {
    orgProvider: provider,
    writeProvider: provider,
    // The ledger reads the *virtual* clock, so a test can walk a token past its
    // five-minute expiry without waiting five minutes.
    confirmations: new ConfirmationRegistry({ now: clock.now }),
    // Fixed, so a token hash is reproducible across two harnesses in one test —
    // which is how "a token from another process is refused" is exercised
    // honestly: the nonce is the same and it is still refused, because the
    // ledger is not.
    processNonce: processNonce ?? 'test-nonce',
    config,
    telemetry: {
      record: () => undefined,
      flush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    },
    identity: { installId: 'test-install', version: '0.1.0', nodeMajor: 22, platform: 'linux' },
    // Cursor issue and expiry stay frozen — every existing test depends on it —
    // while the poll loop reads the virtual clock, which only moves when
    // something sleeps.
    caches: createToolCaches(() => FROZEN_NOW),
    now: clock.now,
    sleep: clock.sleep,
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
    clock,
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

/**
 * Tokens of a tool result, on the same scale the runtime proves against.
 *
 * `estimateTokensOfJson`, not `estimateTokens`: the latter would measure the
 * response re-encoded as a JSON string literal, which is roughly a tenth larger
 * than the text that actually reaches the model.
 */
export function envelopeTokens(result: ToolResult): number {
  return estimateTokensOfJson(result.content[0]?.text ?? '');
}
