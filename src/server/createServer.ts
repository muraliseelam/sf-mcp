/**
 * The server factory. DESIGN.md §3.
 *
 * `buildServer` has **no side effects**: it constructs an `McpServer`, registers
 * whatever the catalog allows at the configured tier, and returns. It opens no
 * connection, starts no transport, reads no file and touches no global. Both
 * front doors call this and then attach a transport, which is what makes "two
 * front doors, one binary, zero duplicated logic" true rather than aspirational.
 *
 * There is no module-level mutable state anywhere in this server; every
 * dependency arrives through `ServerDeps`.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ServerConfig } from '../config.js';
import { createProcessNonce } from '../safety/writeGate.js';
import type { OrgProvider } from '../salesforce/orgProvider.js';
import type { Telemetry } from '../telemetry/telemetry.js';
import { NoopTelemetry } from '../telemetry/telemetry.js';
import { buildInstructions } from './instructions.js';
import {
  V1_TOOL_CATALOG,
  planRegistration,
  registerTools,
  type RegistrationOutcome,
  type ToolDefinition,
} from './registry.js';

export const SERVER_NAME = 'sf-mcp';

export interface ServerDeps {
  /** The one seam to Salesforce. Tests substitute this and nothing else. */
  orgProvider: OrgProvider;
  telemetry?: Telemetry;
  /** Overridable so tests can register fixture tools. Defaults to the v1 catalog. */
  catalog?: readonly ToolDefinition[];
  /** Injected so the token hash is deterministic under test. */
  processNonce?: string;
  version?: string;
}

export interface BuiltServer {
  server: McpServer;
  /** What was registered and what was withheld, for logging and for tests. */
  registration: RegistrationOutcome;
  instructions: string;
  /** Random per process; tokens must not survive a restart (§8.5). */
  processNonce: string;
}

export function buildServer(deps: ServerDeps, config: ServerConfig): BuiltServer {
  const catalog = deps.catalog ?? V1_TOOL_CATALOG;
  const version = deps.version ?? '0.1.0';

  // Plan first: `instructions` must name the withheld tools, and it is needed at
  // construction time — before any tool can be registered.
  const plan = planRegistration(catalog, config.maxTier);

  const instructions = buildInstructions({
    // The org is resolved lazily on first use, so startup neither blocks on the
    // network nor fails when no org is authenticated yet.
    org: null,
    maxTier: config.maxTier,
    withheld: plan.withheld,
    maxResponseTokens: config.maxResponseTokens,
  });

  const server = new McpServer({ name: SERVER_NAME, version }, { instructions });
  const registration = registerTools(server, plan);

  // Held for the tool layer that lands in later milestones; referenced here so
  // the dependency is explicit rather than reached for later from module scope.
  void deps.orgProvider;
  void (deps.telemetry ?? new NoopTelemetry());

  return {
    server,
    registration,
    instructions,
    processNonce: deps.processNonce ?? createProcessNonce(),
  };
}
