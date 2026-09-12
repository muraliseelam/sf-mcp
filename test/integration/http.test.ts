/**
 * The HTTP transports, end to end. DESIGN.md §6, §15 milestone 7.
 *
 * **On the "no network" rule.** These tests bind an ephemeral port on
 * `127.0.0.1` and talk to it from the same process. Nothing leaves the machine,
 * no name is resolved, and no org is contacted — the Salesforce layer is the
 * usual fake. DESIGN.md §14's rule is about live orgs and external services, and
 * a loopback socket is the only way to prove that a real MCP client completes a
 * real handshake over the real transport. Everything that can be decided without
 * a socket is decided in `httpRouting.ts` and `sessions.ts`, which are tested
 * against strings.
 *
 * What this file is here to prove:
 *
 *  - a real MCP client completes a handshake over streamable HTTP and over the
 *    SSE fallback, and the tier filtering holds on both;
 *  - two clients get two independent sessions;
 *  - the origin guard refuses a browser page, on a live socket, with a body a
 *    client can parse;
 *  - shutdown closes the sessions rather than leaking them.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';

import { parseConfig } from '../../src/config.js';
import { buildServer } from '../../src/server/createServer.js';
import { serveHttp, type RunningHttpServer } from '../../src/transports/http.js';
import { SESSION_IDLE_MS } from '../../src/transports/sessions.js';
import { ALL_TOOL_NAMES, TIER_0_TOOL_NAMES, TIER_1_TOOL_NAMES } from '../../src/tools/index.js';
import { fakeOrgProvider } from '../fixtures/fakeOrgProvider.js';
import { virtualClock } from '../fixtures/harness.js';

const running: RunningHttpServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(running.splice(0).map((server) => server.close().catch(() => undefined)));
});

/** Starts a server on an ephemeral loopback port. */
async function start(argv: string[] = [], now?: () => number): Promise<RunningHttpServer> {
  const provider = fakeOrgProvider();
  const config = parseConfig({
    // Port 0 asks the OS for a free port, so these tests never collide with a
    // developer's own server or with each other.
    argv: ['--http', '--port', '0', ...argv],
    env: {},
    cwd: '/work',
  });

  const server = await serveHttp({
    createMcpServer: () =>
      buildServer({ orgProvider: provider, writeProvider: provider, version: '0.1.0' }, config)
        .server,
    config,
    version: '0.1.0',
    ...(now === undefined ? {} : { now }),
  });
  running.push(server);
  return server;
}

function urlOf(server: RunningHttpServer, path: string): URL {
  return new URL(`http://${server.host}:${server.port}${path}`);
}

/**
 * The same `exactOptionalPropertyTypes` bridge `transports/http.ts` needs on the
 * server side: the SDK's client transports declare `onclose` as `(() => void) |
 * undefined`, and `Transport` declares it `onclose?: () => void`. Identical at
 * runtime, different types under this repo's compiler settings.
 */
function asTransport(transport: unknown): Parameters<Client['connect']>[0] {
  return transport as Parameters<Client['connect']>[0];
}

/** A JSON-RPC error body, typed, so the assertions below are checked. */
async function jsonRpcError(
  response: Response,
): Promise<{ jsonrpc: string; error: { code: number; message: string } }> {
  return (await response.json()) as { jsonrpc: string; error: { code: number; message: string } };
}

async function connectStreamable(server: RunningHttpServer): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(asTransport(new StreamableHTTPClientTransport(urlOf(server, '/mcp'))));
  clients.push(client);
  return client;
}

describe('streamable HTTP', () => {
  it('completes a real handshake and lists the Tier 0 tools', async () => {
    const server = await start();
    const client = await connectStreamable(server);

    expect(client.getServerVersion()).toMatchObject({ name: 'sf-mcp', version: '0.1.0' });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TIER_0_TOOL_NAMES].sort());
  });

  it('holds the tier gate over HTTP exactly as it does over stdio', async () => {
    const server = await start(['--allow-write']);
    const client = await connectStreamable(server);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...TIER_0_TOOL_NAMES, ...TIER_1_TOOL_NAMES].sort(),
    );
  });

  it('exposes the Tier 2 tools over HTTP only under both write flags', async () => {
    const server = await start(['--allow-write', '--allow-mutating']);
    const client = await connectStreamable(server);

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([...ALL_TOOL_NAMES].sort());
  });

  it('calls a tool and returns its budgeted envelope', async () => {
    const server = await start();
    const client = await connectStreamable(server);

    const result = await client.callTool({ name: 'org_limits', arguments: {} });
    const text = (result.content as { text: string }[])[0]?.text ?? '';

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(text)).toMatchObject({ meta: { org: { alias: 'uat' } } });
  });

  it('exposes the resources over HTTP too', async () => {
    const server = await start();
    const client = await connectStreamable(server);

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      'org://coverage',
      'org://deploy-history',
      'org://limits',
    ]);
  });

  it('gives two clients two independent sessions', async () => {
    const server = await start();
    await connectStreamable(server);
    await connectStreamable(server);

    expect(server.sessionCount()).toBe(2);
  });

  it('forgets a session the client explicitly terminates', async () => {
    // `close()` on the client only drops its own end; `terminateSession()` is
    // what sends the DELETE the spec defines, and that is the path this checks.
    const server = await start();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(urlOf(server, '/mcp'));
    await client.connect(asTransport(transport));
    expect(server.sessionCount()).toBe(1);

    await transport.terminateSession();

    expect(server.sessionCount()).toBe(0);
  });
});

describe('the SSE fallback', () => {
  it('completes a handshake for a client that has not moved to streamable HTTP', async () => {
    const server = await start();
    const client = new Client({ name: 'legacy-client', version: '1.0.0' });
    clients.push(client);

    await client.connect(asTransport(new SSEClientTransport(urlOf(server, '/sse'))));

    expect(client.getServerVersion()).toMatchObject({ name: 'sf-mcp' });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TIER_0_TOOL_NAMES].sort());
  });

  it('registers the SSE session alongside the streamable ones', async () => {
    const server = await start();
    const client = new Client({ name: 'legacy-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(asTransport(new SSEClientTransport(urlOf(server, '/sse'))));

    expect(server.sessionCount()).toBe(1);
  });

  it('refuses a message for a session it does not have', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/messages?sessionId=nope'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(404);
    expect((await jsonRpcError(response)).error.message).toContain('expire after 30 minutes idle');
  });

  it('names the missing sessionId rather than failing opaquely', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/messages'), { method: 'POST', body: '{}' });

    expect(response.status).toBe(400);
    expect((await jsonRpcError(response)).error.message).toContain('sessionId query parameter');
  });
});

describe('the origin guard, on a live socket', () => {
  it('refuses a request from a web page on another site', async () => {
    // The attack this exists for: any page the user visits can POST to a local
    // port. A firewall cannot help — the request comes from inside the machine.
    const server = await start();

    const response = await fetch(urlOf(server, '/mcp'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: '{}',
    });

    expect(response.status).toBe(403);
    const body = await jsonRpcError(response);
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.message).toContain('evil.example');
  });

  it('accepts a loopback origin, which is a local dev tool', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/'), {
      headers: { origin: `http://localhost:${server.port}` },
    });

    expect(response.status).toBe(200);
  });

  it('accepts any origin once --allow-remote is explicit', async () => {
    const server = await start(['--allow-remote']);

    const response = await fetch(urlOf(server, '/'), {
      headers: { origin: 'https://ui.internal' },
    });

    expect(response.status).toBe(200);
  });
});

describe('routing on a live socket', () => {
  it('serves an index that explains what the port is', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/'));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('/mcp');
    expect(body).toContain('/sse');
  });

  it('answers an unknown path with a JSON-RPC error naming both endpoints', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/graphql'));
    const body = await jsonRpcError(response);

    expect(response.status).toBe(404);
    expect(body.error.message).toContain('/mcp');
    expect(body.error.message).toContain('/sse');
  });

  it('answers a wrong method with 405 and an Allow header', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/sse'), { method: 'DELETE' });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
  });

  it('refuses a GET on /mcp with no session, and says how to get one', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/mcp'));

    expect(response.status).toBe(400);
    expect((await jsonRpcError(response)).error.message).toContain('initialize');
  });

  it('reports an unknown streamable session as 404, not as a protocol error', async () => {
    const server = await start();

    const response = await fetch(urlOf(server, '/mcp'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'not-a-session' },
      body: '{}',
    });

    expect(response.status).toBe(404);
    expect((await jsonRpcError(response)).error.message).toContain('reinitialize');
  });
});

describe('session expiry, on a virtual clock', () => {
  it('closes a session idle past the TTL, and leaves a busy one alone', async () => {
    const time = virtualClock(0);
    const server = await start([], time.now);
    await connectStreamable(server);
    expect(server.sessionCount()).toBe(1);

    // Nothing sleeps: the clock is injected, so thirty minutes is one line.
    time.advance(SESSION_IDLE_MS + 1);
    await server.sweep();

    expect(server.sessionCount()).toBe(0);
  });

  it('does not expire a session that is still being used', async () => {
    const time = virtualClock(0);
    const server = await start([], time.now);
    const client = await connectStreamable(server);

    time.advance(SESSION_IDLE_MS - 1_000);
    await client.listTools();
    time.advance(SESSION_IDLE_MS - 1_000);
    await server.sweep();

    expect(server.sessionCount()).toBe(1);
  });
});

describe('shutdown', () => {
  it('closes every live session and stops listening', async () => {
    const server = await start();
    await connectStreamable(server);
    const url = urlOf(server, '/');

    await server.close();
    running.length = 0;

    expect(server.sessionCount()).toBe(0);
    await expect(fetch(url)).rejects.toThrow();
  });
});
