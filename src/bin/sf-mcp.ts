#!/usr/bin/env node
/**
 * `npx sf-mcp` — the primary front door.
 *
 * Parses flags, builds the server, attaches a transport. No logic of its own:
 * everything below `buildServer` is shared with `sf mcp start`, which is what
 * makes "two front doors, one binary" true rather than a claim.
 *
 * Diagnostics go to **stderr**. stdout is the MCP stream and anything written
 * there corrupts the protocol.
 */

import { ConfigError, parseConfig } from '../config.js';
import { buildServer } from '../server/createServer.js';
import { createSalesforceOrgProvider } from '../salesforce/salesforceOrgProvider.js';
import { createTelemetry } from '../telemetry/telemetry.js';
import { connectTransport } from '../transports/index.js';

const HELP = `sf-mcp — Salesforce MCP server

Usage
  npx sf-mcp [flags]

Safety
  --allow-write                 enable side-effecting tools (deploy_validate, run_apex_tests)
  --allow-production-write      permit writes when the org is production (needs --allow-write)

Context
  --max-response-tokens <n>     per-response budget, 1000-50000 (default 6000)

Org
  --target-org <alias>          org to use; defaults to the CLI's target-org
  --api-version <version>       pin the REST API version
  --project-dir <path>          confine sourcePath arguments to this directory (default: cwd)

Transport
  --http                        serve over HTTP instead of stdio (not in this build)
  --port <n>                    HTTP port (default 3000)
  --host <host>                 HTTP host (default 127.0.0.1)
  --allow-remote                required to bind a non-loopback host

Telemetry (off by default; see README)
  --telemetry                   opt in
  --telemetry-print             print what would be sent, and send nothing

  -h, --help                    show this
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stderr.write(HELP);
    return;
  }

  const config = parseConfig({ argv, env: process.env, cwd: process.cwd() });
  const telemetry = createTelemetry(config.telemetry);

  // One provider object satisfies both seams; they are separate *interfaces* so
  // that a Tier 0 tool cannot reach the write half, not separate objects.
  const provider = createSalesforceOrgProvider({ apiVersion: config.apiVersion });

  const { server } = buildServer(
    { orgProvider: provider, writeProvider: provider, telemetry },
    config,
  );

  await connectTransport(server, config);

  const shutdown = (): void => {
    void telemetry.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((cause: unknown) => {
  if (cause instanceof ConfigError) {
    process.stderr.write(`sf-mcp: ${cause.message}\n${cause.remediation}\n`);
    process.exit(2);
  }
  process.stderr.write(`sf-mcp: ${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exit(1);
});
