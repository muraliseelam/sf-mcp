/**
 * `sf mcp start` — the Salesforce CLI front door.
 *
 * Q2, as decided: the plugin ships in the **same package** as the npx binary.
 * One version, one release, one dependency tree — genuinely "two front doors,
 * one binary" rather than two artefacts that drift.
 *
 * This command translates oclif flags into the same `ServerConfig` argv shape
 * the npx entry parses, then calls the same `buildServer`. It contains no logic
 * of its own, on purpose: a second parser would be a second set of defaults.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';

import { parseConfig } from '../../config.js';
import { createSalesforceOrgProvider } from '../../salesforce/salesforceOrgProvider.js';
import { buildServer } from '../../server/createServer.js';
import { createTelemetry } from '../../telemetry/telemetry.js';
import { connectTransport } from '../../transports/index.js';

export default class McpStart extends SfCommand<void> {
  public static override readonly summary =
    'Run the Salesforce MCP server for use by an MCP client.';

  public static override readonly description =
    'Exposes the target org to an MCP client over stdio, or over streamable HTTP with --http. Read-only by default; every response is bounded by a token budget. This server reads the CLI auth store and never writes it, and it binds loopback only unless --allow-remote is explicit.';

  public static override readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --target-org my-sandbox --allow-write',
    '<%= config.bin %> <%= command.id %> --http --port 3000',
  ];

  public static override readonly flags = {
    'target-org': Flags.string({
      summary: 'Org alias or username to expose. Defaults to the configured target-org.',
    }),
    'api-version': Flags.string({
      summary: 'Pin the REST API version. Defaults to the org maximum.',
    }),
    'allow-write': Flags.boolean({
      summary: 'Enable side-effecting tools (deploy_validate, run_apex_tests).',
      default: false,
    }),
    'allow-mutating': Flags.boolean({
      summary:
        'Enable mutating tools (execute_anonymous_apex, dml_records). Requires --allow-write. Every call needs two-phase confirmation.',
      default: false,
    }),
    'allow-production-write': Flags.boolean({
      summary: 'Permit writes when the org is production. Requires --allow-write.',
      default: false,
    }),
    'max-response-tokens': Flags.integer({
      summary: 'Per-response token budget (1000-50000).',
      default: 6000,
    }),
    'project-dir': Flags.directory({
      summary: 'Confine sourcePath arguments to this directory. Defaults to the current directory.',
      exists: true,
    }),
    telemetry: Flags.boolean({
      summary: 'Opt in to anonymous usage telemetry. Off by default.',
      default: false,
    }),
    'telemetry-print': Flags.boolean({
      summary: 'Print exactly what telemetry would send, and send nothing.',
      default: false,
    }),
    http: Flags.boolean({
      summary: 'Serve over streamable HTTP (with an SSE fallback) instead of stdio.',
      default: false,
    }),
    port: Flags.integer({
      summary: 'HTTP port. Only meaningful with --http.',
      default: 3000,
    }),
    host: Flags.string({
      summary: 'HTTP host. Only meaningful with --http. Non-loopback needs --allow-remote.',
      default: '127.0.0.1',
    }),
    'allow-remote': Flags.boolean({
      summary:
        'Permit binding a non-loopback host. This server has no authentication of its own, so only pass it behind your own authenticating proxy.',
      default: false,
    }),
  };

  public async run(): Promise<void> {
    const { flags } = await this.parse(McpStart);

    // Round-tripping through the same argv parser the npx entry uses is
    // deliberate: it keeps one set of defaults, one range check, and one place
    // where the loopback-binding refusal lives.
    const config = parseConfig({
      argv: toArgv(flags),
      env: process.env,
      cwd: process.cwd(),
    });

    const telemetry = createTelemetry(config.telemetry);

    // One provider object satisfies both seams; they are separate *interfaces*
    // so that a Tier 0 tool cannot reach the write half, not separate objects.
    const provider = createSalesforceOrgProvider({ apiVersion: config.apiVersion });

    // Shared provider, one server per HTTP session. See `transports/http.ts`.
    const createMcpServer = (): McpServer =>
      buildServer(
        { orgProvider: provider, writeProvider: provider, telemetry, version: this.config.version },
        config,
      ).server;

    await connectTransport({
      server: createMcpServer(),
      createMcpServer,
      config,
      version: this.config.version,
      // stdout is the MCP stream in stdio mode, so diagnostics go to stderr —
      // never through oclif's own logger, which writes to stdout.
      log: (line) =>
        process.stderr.write(`sf-mcp: ${line}
`),
    });
  }
}

type StartFlags = {
  'target-org'?: string | undefined;
  'api-version'?: string | undefined;
  'allow-write': boolean;
  'allow-mutating': boolean;
  'allow-production-write': boolean;
  'max-response-tokens': number;
  'project-dir'?: string | undefined;
  telemetry: boolean;
  'telemetry-print': boolean;
  http: boolean;
  port: number;
  host: string;
  'allow-remote': boolean;
};

/** Exported for test: the flag-to-argv translation is the only logic here. */
export function toArgv(flags: StartFlags): string[] {
  const argv: string[] = ['--max-response-tokens', String(flags['max-response-tokens'])];

  if (flags['allow-write']) argv.push('--allow-write');
  if (flags['allow-mutating']) argv.push('--allow-mutating');
  if (flags['allow-production-write']) argv.push('--allow-production-write');
  if (flags.telemetry) argv.push('--telemetry');
  if (flags['telemetry-print']) argv.push('--telemetry-print');
  if (flags['allow-remote']) argv.push('--allow-remote');

  // `--port` and `--host` are only emitted alongside `--http`. oclif always
  // supplies their defaults, and passing them without --http would make the
  // loopback-binding refusal in parseConfig fire on a stdio server that binds
  // nothing at all.
  if (flags.http) {
    argv.push('--http', '--port', String(flags.port), '--host', flags.host);
  }

  const targetOrg = flags['target-org'];
  if (targetOrg !== undefined) argv.push('--target-org', targetOrg);

  const apiVersion = flags['api-version'];
  if (apiVersion !== undefined) argv.push('--api-version', apiVersion);

  const projectDir = flags['project-dir'];
  if (projectDir !== undefined) argv.push('--project-dir', projectDir);

  return argv;
}
