/**
 * The stdio transport — the primary front door, and what goes in client configs.
 *
 * Nothing may write to stdout while this is connected: stdout *is* the MCP
 * stream, and a stray `console.log` corrupts the protocol in a way that presents
 * as an unexplained client disconnect. The eslint config bans `console` outside
 * the CLI entry points for exactly this reason.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export async function connectStdio(server: McpServer): Promise<StdioServerTransport> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return transport;
}
