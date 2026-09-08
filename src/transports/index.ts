/**
 * Transport selection. DESIGN.md §6.
 *
 * stdio is the primary front door and what goes in client configs; HTTP is for
 * clients that cannot spawn a process. The two differ in more than plumbing —
 * stdio has exactly one session and HTTP has many, each with its own server —
 * so the shapes they return differ too, and the caller is told which it got
 * rather than having to guess.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ServerConfig } from '../config.js';
import { serveHttp, type HttpLogger, type RunningHttpServer } from './http.js';
import { connectStdio } from './stdio.js';

export interface ConnectTransportDeps {
  /**
   * The already-built server, for stdio.
   *
   * HTTP ignores it and uses the factory instead: one `McpServer` serves one
   * transport, and HTTP serves many clients.
   */
  server: McpServer;
  /** A fresh server per HTTP session. Ignored by stdio. */
  createMcpServer: () => McpServer;
  config: ServerConfig;
  version: string;
  /** Diagnostics. Never stdout in stdio mode — that is the protocol stream. */
  log?: HttpLogger;
}

export type ConnectedTransport = { kind: 'stdio' } | { kind: 'http'; server: RunningHttpServer };

export async function connectTransport(deps: ConnectTransportDeps): Promise<ConnectedTransport> {
  switch (deps.config.transport.kind) {
    case 'stdio':
      await connectStdio(deps.server);
      return { kind: 'stdio' };

    case 'http': {
      const server = await serveHttp({
        createMcpServer: deps.createMcpServer,
        config: deps.config,
        version: deps.version,
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });
      return { kind: 'http', server };
    }
  }
}

export { connectStdio, serveHttp };
export type { RunningHttpServer, HttpLogger };
