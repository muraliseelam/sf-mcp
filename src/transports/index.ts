/**
 * Transport selection.
 *
 * HTTP lands in milestone 7 (DESIGN.md §15). Until then `--http` is refused
 * loudly at startup rather than silently falling back to stdio: a caller who
 * asked for a listening port and got a stdio server would see a client that
 * never connects and no explanation.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { ConfigError, type ServerConfig } from '../config.js';
import { connectStdio } from './stdio.js';

export async function connectTransport(server: McpServer, config: ServerConfig): Promise<void> {
  switch (config.transport.kind) {
    case 'stdio':
      await connectStdio(server);
      return;
    case 'http':
      throw new ConfigError(
        'HTTP transport is not implemented in this build (it lands in milestone 7). Refusing rather than silently starting a stdio server, which would leave your client waiting for a connection that never arrives.',
        'Drop --http to run over stdio, which is the mode MCP client configs use.',
      );
  }
}

export { connectStdio };
