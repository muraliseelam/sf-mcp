/**
 * Full MCP handshake over an in-memory transport. DESIGN.md §14.
 *
 * This is the test that proves the tier filtering is real rather than internal
 * bookkeeping: it asks the server for `tools/list` the way a client does, and
 * checks that a withheld tool is genuinely absent from the protocol response —
 * not merely flagged somewhere.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { parseConfig, type ServerConfig } from '../../src/config.js';
import { SafetyTier } from '../../src/safety/tiers.js';
import { buildServer } from '../../src/server/createServer.js';
import { MAX_PROGRESS_NOTIFICATIONS, type ToolDefinition } from '../../src/server/registry.js';
import { fakeOrgProvider } from '../fixtures/fakeOrgProvider.js';
import { virtualClock } from '../fixtures/harness.js';
import {
  ALL_TOOL_NAMES,
  TIER_0_TOOL_NAMES,
  TIER_1_TOOL_NAMES,
  TIER_2_TOOL_NAMES,
  V1_TOOL_NAMES,
} from '../../src/tools/index.js';

const READ_TOOL: ToolDefinition = {
  name: 'soql_query',
  tier: SafetyTier.Read,
  description:
    'Query records (data). For schema use describe_object. Returns one budget-bounded page.',
  inputSchema: { soql: z.string() },
  handler: (args) => ({
    content: [{ type: 'text' as const, text: `queried ${String(args['soql'])}` }],
  }),
};

const WRITE_TOOL: ToolDefinition = {
  name: 'deploy_validate',
  tier: SafetyTier.SideEffecting,
  description: 'Validate a deployment without persisting it. Takes an org-wide deploy lock.',
  handler: () => ({ content: [{ type: 'text' as const, text: 'validated' }] }),
};

const MUTATING_TOOL: ToolDefinition = {
  name: 'dml_records',
  tier: SafetyTier.Mutating,
  description: 'Write records. Requires two-phase confirmation.',
  handler: () => ({ content: [{ type: 'text' as const, text: 'written' }] }),
};

const CATALOG = [READ_TOOL, WRITE_TOOL, MUTATING_TOOL];

function config(argv: string[] = []): ServerConfig {
  return parseConfig({ argv, env: {}, cwd: '/work' });
}

/** Builds a server, connects a real client to it, and returns the client. */
async function connect(argv: string[] = [], catalog = CATALOG) {
  const built = buildServer(
    { orgProvider: fakeOrgProvider(), catalog, processNonce: 'test-nonce', version: '0.1.0' },
    config(argv),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });

  await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, built };
}

describe('handshake', () => {
  it('completes and reports the server identity', async () => {
    const { client } = await connect();

    expect(client.getServerVersion()).toMatchObject({ name: 'sf-mcp', version: '0.1.0' });
    await client.close();
  });

  it('sends instructions naming the withheld tools and the flag', async () => {
    const { client } = await connect();

    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('Read-only tools are enabled.');
    expect(instructions).toContain('deploy_validate');
    expect(instructions).toContain('--allow-write');
    await client.close();
  });
});

describe('tools/list tier filtering (row 17)', () => {
  it('omits every tool above the ceiling from the protocol response', async () => {
    const { client } = await connect();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual(['soql_query']);
    await client.close();
  });

  it('includes side-effecting tools once --allow-write is passed', async () => {
    const { client } = await connect(['--allow-write']);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(['deploy_validate', 'soql_query']);
    // Q1: no flag reaches Tier 2, so the mutating tool stays absent.
    expect(tools.map((tool) => tool.name)).not.toContain('dml_records');
    await client.close();
  });

  it('exposes the model-facing description verbatim, since it is the API', async () => {
    const { client } = await connect();

    const { tools } = await client.listTools();

    expect(tools[0]!.description).toBe(READ_TOOL.description);
    await client.close();
  });

  it('exposes the declared input schema', async () => {
    const { client } = await connect();

    const { tools } = await client.listTools();

    expect(tools[0]!.inputSchema).toMatchObject({ type: 'object' });
    await client.close();
  });
});

describe('tools/call', () => {
  it('invokes a registered tool', async () => {
    const { client } = await connect();

    const result = await client.callTool({
      name: 'soql_query',
      arguments: { soql: 'SELECT Id FROM Account' },
    });

    expect(result.content).toEqual([{ type: 'text', text: 'queried SELECT Id FROM Account' }]);
    await client.close();
  });

  it('reports a withheld tool as not found, not as forbidden', async () => {
    const { client } = await connect();

    const result = await client.callTool({ name: 'deploy_validate', arguments: {} });

    // The distinction matters: the tool is absent from the server, not gated
    // inside it. A model reading "not found" has nothing to argue with.
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Tool deploy_validate not found');
    await client.close();
  });
});

describe('buildServer', () => {
  it('has no side effects: it opens no connection', () => {
    const provider = fakeOrgProvider();
    buildServer({ orgProvider: provider, catalog: CATALOG }, config());

    expect(provider.calls.getConnection).toBe(0);
    expect(provider.calls.listAuthorizations).toBe(0);
  });

  it('reports what it registered and what it withheld', () => {
    const built = buildServer({ orgProvider: fakeOrgProvider(), catalog: CATALOG }, config());

    expect(built.registration.registered).toEqual(['soql_query']);
    expect(built.registration.withheld.map((tool) => tool.name)).toEqual([
      'deploy_validate',
      'dml_records',
    ]);
  });

  it('names the --target-org alias in instructions without contacting it', () => {
    const provider = fakeOrgProvider();
    const built = buildServer({ orgProvider: provider }, config(['--target-org', 'uat']));

    expect(built.instructions).toContain('Org: "uat", as configured with --target-org');
    expect(provider.calls.getConnection).toBe(0);
  });

  it('mints a process nonce when none is injected', () => {
    const first = buildServer({ orgProvider: fakeOrgProvider() }, config());
    const second = buildServer({ orgProvider: fakeOrgProvider() }, config());

    expect(first.processNonce).not.toBe(second.processNonce);
  });

  it('registers the nine Tier 0 tools from the real catalog and withholds the four above', () => {
    const built = buildServer({ orgProvider: fakeOrgProvider() }, config());

    expect(built.registration.registered).toEqual([...TIER_0_TOOL_NAMES]);
    expect(built.registration.withheld.map((tool) => tool.name)).toEqual([
      ...TIER_1_TOOL_NAMES,
      ...TIER_2_TOOL_NAMES,
    ]);
  });

  it('registers eleven under --allow-write and still withholds the two Tier 2 tools', () => {
    const built = buildServer({ orgProvider: fakeOrgProvider() }, config(['--allow-write']));

    expect(built.registration.registered).toEqual([...TIER_0_TOOL_NAMES, ...TIER_1_TOOL_NAMES]);
    expect(built.registration.withheld.map((tool) => tool.name)).toEqual([...TIER_2_TOOL_NAMES]);
  });

  it('registers all thirteen only under --allow-write --allow-mutating', () => {
    const built = buildServer(
      { orgProvider: fakeOrgProvider() },
      config(['--allow-write', '--allow-mutating']),
    );

    expect(built.registration.registered).toEqual([...ALL_TOOL_NAMES]);
    expect(built.registration.withheld).toEqual([]);
  });

  it('registers the three v1 resources', () => {
    const built = buildServer({ orgProvider: fakeOrgProvider() }, config());

    expect(built.resources).toEqual(['org-limits', 'org-deploy-history', 'org-coverage']);
  });

  it('opens no connection while building the real catalog', () => {
    // Nine tools, three resources, and not a single call to the org. Startup
    // must not block on the network or fail when nothing is authenticated yet.
    const provider = fakeOrgProvider();
    buildServer({ orgProvider: provider }, config());

    expect(provider.calls.getConnection).toBe(0);
    expect(provider.calls.listAuthorizations).toBe(0);
  });
});

describe('the real v1 catalog over a handshake', () => {
  it('lists nine tools, each with a description and an input schema', async () => {
    const built = buildServer(
      { orgProvider: fakeOrgProvider(), processNonce: 'test-nonce', version: '0.1.0' },
      config(),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([...V1_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect(tool.description ?? '').not.toBe('');
      expect(tool.inputSchema).toBeDefined();
    }

    await client.close();
  });

  it('exposes the three resources to a client', async () => {
    const built = buildServer(
      { orgProvider: fakeOrgProvider(), processNonce: 'test-nonce', version: '0.1.0' },
      config(),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      'org://coverage',
      'org://deploy-history',
      'org://limits',
    ]);

    await client.close();
  });
});

describe('the Tier 1 tools over a handshake', () => {
  /** A server over the real catalog, with the fake org behind it. */
  async function connectReal(argv: string[] = []) {
    const provider = fakeOrgProvider({ deployId: '0Af000000000002AAA' });
    // A virtual clock, so a 60-second `wait` runs in microseconds and no test
    // here touches a real timer.
    const clock = virtualClock();
    const built = buildServer(
      {
        orgProvider: provider,
        writeProvider: provider,
        processNonce: 'test-nonce',
        version: '0.1.0',
        now: clock.now,
        sleep: clock.sleep,
      },
      config(argv),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, provider };
  }

  it('hides both Tier 1 tools from tools/list by default', async () => {
    const { client } = await connectReal();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([...TIER_0_TOOL_NAMES].sort());
    for (const name of TIER_1_TOOL_NAMES) {
      expect(tools.map((tool) => tool.name)).not.toContain(name);
    }
    await client.close();
  });

  it('lists eleven under --allow-write, each with a description and a schema', async () => {
    const { client } = await connectReal(['--allow-write']);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...TIER_0_TOOL_NAMES, ...TIER_1_TOOL_NAMES].sort(),
    );
    for (const tool of tools) {
      expect(tool.description ?? '').not.toBe('');
      expect(tool.inputSchema).toBeDefined();
    }
    await client.close();
  });

  it('lists all thirteen under --allow-write --allow-mutating, and each Tier 2 schema names the token', async () => {
    const { client } = await connectReal(['--allow-write', '--allow-mutating']);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([...ALL_TOOL_NAMES].sort());
    for (const name of TIER_2_TOOL_NAMES) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(JSON.stringify(tool?.inputSchema)).toContain('confirmationToken');
    }
    await client.close();
  });

  it('instructions name both flags for the withheld Tier 2 tools', async () => {
    const { client } = await connectReal(['--allow-write']);

    const instructions = client.getInstructions() ?? '';

    expect(instructions).toContain('dml_records');
    expect(instructions).toContain('execute_anonymous_apex');
    expect(instructions).toContain('--allow-write --allow-mutating');
    await client.close();
  });

  it('says in instructions which flag would enable the withheld Tier 1 tools', async () => {
    const { client } = await connectReal();

    const instructions = client.getInstructions() ?? '';

    expect(instructions).toContain('deploy_validate');
    expect(instructions).toContain('run_apex_tests');
    expect(instructions).toContain('--allow-write');
    await client.close();
  });

  it('calls a Tier 1 tool end to end and starts exactly one validation', async () => {
    const { client, provider } = await connectReal(['--allow-write']);

    const result = await client.callTool({
      name: 'deploy_validate',
      arguments: { sourcePath: 'force-app' },
    });

    expect(result.isError).not.toBe(true);
    expect(provider.writes.validateDeploy).toBe(1);
    expect(provider.validations[0]?.options.checkOnly).toBe(true);
    await client.close();
  });

  it('reports a withheld Tier 1 tool as not found, not as forbidden', async () => {
    const { client, provider } = await connectReal();

    const result = await client.callTool({
      name: 'run_apex_tests',
      arguments: { classNames: ['AccountServiceTest'] },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('not found');
    // The point: not registered means nothing reached the org either.
    expect(provider.writes.enqueueApexTests).toBe(0);
    await client.close();
  });

  it('streams progress notifications to a client that asked for them', async () => {
    const { client } = await connectReal(['--allow-write']);
    const seen: { progress: number; message?: string }[] = [];

    await client.callTool(
      { name: 'deploy_validate', arguments: { sourcePath: 'force-app', wait: 60 } },
      undefined,
      {
        onprogress: (progress) => {
          seen.push({
            progress: progress.progress,
            ...(progress.message === undefined ? {} : { message: progress.message }),
          });
        },
      },
    );

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.message).toContain('Validating');
    // Bounded by construction, whatever the poll count.
    expect(seen.length).toBeLessThanOrEqual(MAX_PROGRESS_NOTIFICATIONS);
    await client.close();
  });

  it('sends no progress to a client that did not ask, and still answers', async () => {
    const { client } = await connectReal(['--allow-write']);

    const result = await client.callTool({
      name: 'deploy_validate',
      arguments: { sourcePath: 'force-app', wait: 60 },
    });

    expect(result.isError).not.toBe(true);
    await client.close();
  });
});
