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
import { SfMcpError } from '../errors.js';
import { ConfirmationRegistry, createProcessNonce } from '../safety/writeGate.js';
import type { OrgProvider, WriteOrgProvider } from '../salesforce/orgProvider.js';
import { realSleep } from '../salesforce/polling.js';
import type { Telemetry } from '../telemetry/telemetry.js';
import { NoopTelemetry } from '../telemetry/telemetry.js';
import { buildToolCatalog } from '../tools/index.js';
import { createToolCaches, type TelemetryIdentity } from '../tools/runtime.js';
import type { WriteToolContext } from '../tools/writeRuntime.js';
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
  /** The read seam to Salesforce. Tests substitute this and nothing else. */
  orgProvider: OrgProvider;
  /**
   * The write seam, kept separate from `orgProvider` so that a Tier 0 tool —
   * whose context is typed `ToolContext` — cannot reach it (§8.1).
   *
   * Optional, and defaults to a provider that refuses. A server started without
   * `--allow-write` registers no Tier 1 tool, so the default is only ever
   * reached if registration and configuration have disagreed, which is a wiring
   * bug and says so rather than opening a connection.
   */
  writeProvider?: WriteOrgProvider;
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
  /** Injected so a backoff curve runs in microseconds under test. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

/**
 * The write provider a server gets when nobody supplied one.
 *
 * Refusing rather than throwing at construction: `buildServer` has no side
 * effects and must stay constructible for a read-only server, which is the
 * common case and never touches this.
 */
function unwiredWriteProvider(): WriteOrgProvider {
  return {
    getWriteConnection: () =>
      Promise.reject(
        new SfMcpError(
          'WRITE_NOT_ALLOWED',
          'This server was built without a write provider, so no side-effecting tool can reach an org. Tools above the read tier are not registered, so this should be unreachable.',
          'Report this: it means the tool catalog and the server configuration disagree. Restarting without --allow-write is a safe workaround.',
        ),
      ),
  };
}

export function buildServer(deps: ServerDeps, config: ServerConfig): BuiltServer {
  const version = deps.version ?? '0.1.0';
  const now = deps.now ?? Date.now;
  // Minted here, before the context, because both the context and the returned
  // `BuiltServer` must report the *same* nonce — a token hashed with one and
  // checked against another would never match.
  const processNonce = deps.processNonce ?? createProcessNonce();

  // One context, built here and shared by every tool and resource. Nothing about
  // an org, a cache or a clock is ambient, which is what lets a test construct a
  // whole server with a fake provider and a frozen clock.
  const ctx: WriteToolContext = {
    orgProvider: deps.orgProvider,
    writeProvider: deps.writeProvider ?? unwiredWriteProvider(),
    // Per server instance. Two HTTP sessions get two servers and therefore two
    // ledgers, so one session's confirmation is not presentable by another.
    confirmations: new ConfirmationRegistry({ now }),
    processNonce,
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
    sleep: deps.sleep ?? realSleep,
  };

  const catalog = deps.catalog ?? buildToolCatalog(ctx);

  // Plan first: `instructions` must name the withheld tools, and it is needed at
  // construction time — before any tool can be registered.
  const plan = planRegistration(catalog, config.maxTier);

  const instructions = buildInstructions({
    // The org is resolved lazily on first use, so startup neither blocks on the
    // network nor fails when no org is authenticated yet. A configured alias is
    // still named, because it is the one thing known for certain at this point.
    org: config.targetOrg === undefined ? null : { alias: config.targetOrg, configured: true },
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
    processNonce,
  };
}
