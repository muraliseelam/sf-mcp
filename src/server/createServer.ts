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
import { buildToolCatalog } from '../tools/index.js';
import { createToolCaches, type TelemetryIdentity, type ToolContext } from '../tools/runtime.js';
import { buildInstructions } from './instructions.js';
import { registerResources } from './resources.js';
import {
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
  /** Session and client identity for telemetry events. */
  identity?: TelemetryIdentity;
  /** Injected so cursor issue and expiry are deterministic under test. */
  now?: () => number;
}

export interface BuiltServer {
  server: McpServer;
  /** What was registered and what was withheld, for logging and for tests. */
  registration: RegistrationOutcome;
  /** Resource names registered, for logging and for tests. */
  resources: readonly string[];
  instructions: string;
  /** Random per process; tokens must not survive a restart (§8.5). */
  processNonce: string;
}

export function buildServer(deps: ServerDeps, config: ServerConfig): BuiltServer {
  const version = deps.version ?? '0.1.0';
  const now = deps.now ?? Date.now;

  // One context, built here and shared by every tool and resource. Nothing about
  // an org, a cache or a clock is ambient, which is what lets a test construct a
  // whole server with a fake provider and a frozen clock.
  const ctx: ToolContext = {
    orgProvider: deps.orgProvider,
    config,
    telemetry: deps.telemetry ?? new NoopTelemetry(),
    identity: deps.identity ?? {
      installId: 'unknown',
      version,
      nodeMajor: Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10),
      platform: process.platform,
    },
    caches: createToolCaches(now),
    now,
  };

  const catalog = deps.catalog ?? buildToolCatalog(ctx);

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
  const resources = registerResources(server, ctx);

  return {
    server,
    registration,
    resources,
    instructions,
    processNonce: deps.processNonce ?? createProcessNonce(),
  };
}
