/**
 * Streamable HTTP + SSE. DESIGN.md §6, §15 milestone 7.
 *
 * Deliberately thin, for the same reason `salesforceOrgProvider.ts` is: the
 * decisions — which endpoint, whether the request is allowed, when a session
 * expires — live in `httpRouting.ts` and `sessions.ts`, which are pure and
 * tested without a socket. This file is the wiring.
 *
 * ### One server per session
 *
 * Each session gets its **own** `McpServer` from the injected factory. An
 * `McpServer` connects to exactly one transport, and sharing one across
 * sessions would mean two clients sharing a cursor clock, a limits cache and a
 * process nonce. `buildServer` has no side effects and opens no connection, so
 * making a fresh one per session is cheap.
 *
 * ### Streamable HTTP is primary, SSE is the fallback
 *
 * The spec's current transport is streamable HTTP on `/mcp`. The older
 * HTTP+SSE transport is registered alongside it on `/sse` + `/messages` for
 * clients that have not moved, exactly as §6 describes — not as a redirect, but
 * as a second real endpoint, because the two speak different protocols.
 *
 * ### Security posture
 *
 * This server has **no authentication of its own** and holds an authenticated
 * Salesforce session. It binds loopback unless `--allow-remote` is explicit
 * (refused in `config.ts`, at parse time), and it refuses cross-origin browser
 * requests even on loopback (`guardRequest`). That is the whole of it, and the
 * README says so rather than implying more.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type { ServerConfig } from '../config.js';
import {
  SSE_MESSAGE_PATH,
  guardRequest,
  indexBody,
  routeRequest,
  type Route,
} from './httpRouting.js';
import {
  SESSION_SWEEP_INTERVAL_MS,
  SessionRegistry,
  closeAll,
  type SessionHandle,
} from './sessions.js';

/** Diagnostics go here. Injected, because stdout is the MCP stream in the other mode. */
export type HttpLogger = (line: string) => void;

export interface HttpServerDeps {
  /** A fresh `McpServer` per session. See the module comment. */
  createMcpServer: () => McpServer;
  config: ServerConfig;
  version: string;
  log?: HttpLogger;
  /** Injected so the idle-expiry rule is testable without waiting 30 minutes. */
  now?: () => number;
}

export interface RunningHttpServer {
  /** The bound port, which is the ephemeral one when `--port 0` was asked for. */
  port: number;
  host: string;
  /** Live session count, for logging and for tests. */
  sessionCount: () => number;
  /** Runs one idle sweep now. Exposed so a test need not wait for the timer. */
  sweep: () => Promise<void>;
  close: () => Promise<void>;
}

interface Session extends SessionHandle {
  kind: 'streamable' | 'sse';
  handleRequest: (req: IncomingMessage, res: ServerResponse, body?: unknown) => Promise<void>;
}

/**
 * Binds the HTTP server and starts serving.
 *
 * @throws Error when the port cannot be bound, with the port in the message —
 *         "EADDRINUSE" on its own does not say which port.
 */
export async function serveHttp(deps: HttpServerDeps): Promise<RunningHttpServer> {
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? Date.now;
  const { host, port, allowRemote } = deps.config.transport;

  const sessions = new SessionRegistry<Session>({
    now,
    onEvicted: (sessionId, reason) =>
      log(`session ${sessionId} closed (${reason}); its client will need to reconnect`),
  });

  const httpServer = createServer((req, res) => {
    // The handler is sync from node's point of view; a rejection here would be
    // an unhandled rejection that takes the process down, so it is caught and
    // turned into a 500 rather than left to escape.
    void handle(req, res).catch((cause: unknown) => {
      log(`request failed: ${describe(cause)}`);
      if (!res.headersSent) sendJson(res, 500, errorBody('Internal error handling this request.'));
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const verdict = guardRequest({
      host: req.headers.host,
      origin: headerOf(req.headers['origin']),
      allowRemote,
    });
    if (!verdict.allowed) {
      log(verdict.reason);
      sendJson(res, 403, errorBody(verdict.reason));
      return;
    }

    const route = routeRequest(req.method, req.url);
    await dispatch(route, req, res);
  }

  async function dispatch(route: Route, req: IncomingMessage, res: ServerResponse): Promise<void> {
    switch (route.kind) {
      case 'index':
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(indexBody({ version: deps.version, host, port: boundPort }));
        return;

      case 'streamable':
        await handleStreamable(req, res);
        return;

      case 'sse-open':
        await openSseStream(res);
        return;

      case 'sse-message':
        await handleSseMessage(route.sessionId, req, res);
        return;

      case 'method-not-allowed':
        res.setHeader('allow', route.allowed.join(', '));
        sendJson(
          res,
          405,
          errorBody(
            `${req.method ?? 'GET'} is not accepted here; this endpoint takes ${route.allowed.join(' or ')}. If your client is using the older HTTP+SSE transport, point it at /sse instead of /mcp.`,
          ),
        );
        return;

      case 'not-found':
        sendJson(
          res,
          404,
          errorBody(
            'No such endpoint. Streamable HTTP is at /mcp; the older HTTP+SSE transport is at /sse with messages posted to /messages.',
          ),
        );
        return;
    }
  }

  // --- Streamable HTTP -------------------------------------------------------

  async function handleStreamable(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionId = headerOf(req.headers['mcp-session-id']);

    if (sessionId !== undefined) {
      const existing = sessions.get(sessionId);
      if (existing === undefined || existing.kind !== 'streamable') {
        // 404, per the spec: an expired session is indistinguishable from one
        // that never existed, and the client's move is the same either way.
        sendJson(
          res,
          404,
          errorBody(
            `Unknown session "${sessionId}". Sessions expire after 30 minutes idle; reinitialize to get a new one.`,
          ),
        );
        return;
      }
      if (req.method === 'DELETE') sessions.remove(sessionId);
      await existing.handleRequest(req, res);
      return;
    }

    if (req.method !== 'POST') {
      sendJson(
        res,
        400,
        errorBody(
          'A GET or DELETE on /mcp needs an mcp-session-id header. Send an initialize request by POST first.',
        ),
      );
      return;
    }

    // No session id and a POST: this is an initialize. The transport mints the
    // id and tells us through `onsessioninitialized`.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        const evicted = sessions.add(id, session);
        // Awaited nowhere on purpose: eviction is bookkeeping, and making
        // initialize wait on someone else's socket closing would be worse.
        if (evicted.length > 0) log(`evicted ${evicted.length} session(s) to stay under the cap`);
        log(`streamable session ${id} opened (${sessions.size} live)`);
      },
      onsessionclosed: (id) => {
        sessions.remove(id);
        log(`streamable session ${id} closed by its client`);
      },
    });

    const server = deps.createMcpServer();
    const session: Session = {
      kind: 'streamable',
      handleRequest: (request, response, body) => transport.handleRequest(request, response, body),
      close: async () => {
        await transport.close();
        await server.close();
      },
    };

    await server.connect(asTransport(transport));
    await transport.handleRequest(req, res);
  }

  // --- SSE fallback ----------------------------------------------------------

  async function openSseStream(res: ServerResponse): Promise<void> {
    const transport = new SSEServerTransport(SSE_MESSAGE_PATH, res);
    const server = deps.createMcpServer();
    const session: Session = {
      kind: 'sse',
      handleRequest: (request, response, body) =>
        transport.handlePostMessage(request, response, body),
      close: async () => {
        await transport.close();
        await server.close();
      },
    };

    const sessionId = transport.sessionId;
    sessions.add(sessionId, session);
    log(`sse session ${sessionId} opened (${sessions.size} live)`);

    // The client is gone when the socket is; without this the session would sit
    // until the idle sweep noticed, holding a connection nobody is reading.
    res.on('close', () => {
      if (sessions.remove(sessionId) !== undefined) {
        log(`sse session ${sessionId} closed by its client`);
      }
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });

    await server.connect(asTransport(transport));
  }

  async function handleSseMessage(
    sessionId: string | null,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (sessionId === null) {
      sendJson(
        res,
        400,
        errorBody(
          'POST /messages needs a sessionId query parameter, which the server sent as the first event on your /sse stream.',
        ),
      );
      return;
    }
    const session = sessions.get(sessionId);
    if (session === undefined || session.kind !== 'sse') {
      sendJson(
        res,
        404,
        errorBody(
          `Unknown SSE session "${sessionId}". Sessions expire after 30 minutes idle; reopen the /sse stream to get a new one.`,
        ),
      );
      return;
    }
    await session.handleRequest(req, res);
  }

  // --- Lifecycle -------------------------------------------------------------

  async function sweep(): Promise<void> {
    const failures = await closeAll(sessions.takeIdle());
    for (const failure of failures) {
      log(`session ${failure.sessionId} did not close cleanly: ${describe(failure.cause)}`);
    }
  }

  const boundPort = await listen(httpServer, host, port);

  const sweepTimer = setInterval(() => {
    void sweep();
  }, SESSION_SWEEP_INTERVAL_MS);
  // The sweep must never be the reason the process stays alive.
  sweepTimer.unref();

  log(
    `sf-mcp listening on http://${host}:${boundPort} (streamable HTTP at /mcp, SSE fallback at /sse)`,
  );
  if (allowRemote) {
    log(
      'WARNING: --allow-remote is set. This server has no authentication of its own and holds an authenticated Salesforce session; make sure something in front of it does.',
    );
  }

  return {
    port: boundPort,
    host,
    sessionCount: () => sessions.size,
    sweep,
    close: async () => {
      clearInterval(sweepTimer);
      const failures = await closeAll(sessions.takeAll());
      for (const failure of failures) {
        log(`session ${failure.sessionId} did not close cleanly: ${describe(failure.cause)}`);
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((cause) => (cause === undefined ? resolve() : reject(cause)));
      });
    },
  };
}

/** Binds, and turns a bare errno into a message that names the port. */
function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', (cause: NodeJS.ErrnoException) => {
      reject(
        new Error(
          cause.code === 'EADDRINUSE'
            ? `Port ${port} on ${host} is already in use. Pass --port with a free port, or stop whatever is holding it.`
            : `Could not listen on ${host}:${port}: ${cause.message}`,
          { cause },
        ),
      );
    });
    server.listen(port, host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : port);
    });
  });
}

/**
 * Bridges one type mismatch between the SDK and this repo's compiler settings.
 *
 * `server.connect` takes the SDK's `Transport`, which declares `onclose?: () =>
 * void`. Both HTTP transports implement it as an accessor typed `(() => void) |
 * undefined`, and under `exactOptionalPropertyTypes: true` those are different
 * types even though they are the same thing at runtime — and the SDK's own
 * classes are exactly what `connect` is meant to receive.
 *
 * Bridged once, here, with a name that says what it is, rather than at each of
 * the two call sites.
 */
function asTransport(transport: StreamableHTTPServerTransport | SSEServerTransport): Transport {
  return transport as unknown as Transport;
}

/** Node gives a repeated header as an array; we want one value or none. */
function headerOf(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text, 'utf8'),
  });
  res.end(text);
}

/**
 * A JSON-RPC error body, so a client that is speaking MCP gets something it can
 * parse rather than an HTML error page.
 */
export function errorBody(message: string): {
  jsonrpc: '2.0';
  error: { code: number; message: string };
  id: null;
} {
  // -32000 is the JSON-RPC "implementation-defined server error" range; these
  // are transport-level refusals, not protocol errors.
  return { jsonrpc: '2.0', error: { code: -32000, message }, id: null };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
