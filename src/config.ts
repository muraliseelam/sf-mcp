/**
 * Configuration loading: flags and environment into one frozen `ServerConfig`.
 *
 * Pure. `parseConfig` takes argv, env and cwd as arguments and touches neither
 * `process` nor the filesystem, so every rule below is a unit test rather than a
 * spawned process.
 *
 * Both front doors (`npx sf-mcp-server` and `sf mcp start`) call this, which is what
 * keeps "two front doors, one binary" true rather than aspirational.
 */

import { isAbsolute, resolve } from 'node:path';

import { SafetyTier } from './safety/tiers.js';

/**
 * A startup failure, distinct from `SfMcpError`.
 *
 * `SfMcpError` codes are a closed enum that reaches a *model* inside a tool
 * result. A bad `--port` never reaches a model: the process has not finished
 * starting. It goes to stderr and exits non-zero, so it gets its own type rather
 * than being forced into an enum it does not belong in.
 */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly remediation: string,
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_MAX_RESPONSE_TOKENS = 6_000;
export const MIN_MAX_RESPONSE_TOKENS = 1_000;
export const MAX_MAX_RESPONSE_TOKENS = 50_000;
export const DEFAULT_HTTP_PORT = 3_000;
export const DEFAULT_HTTP_HOST = '127.0.0.1';

/** Hosts that keep an authenticated Salesforce session on this machine only. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface TransportConfig {
  kind: 'stdio' | 'http';
  port: number;
  host: string;
  /** Required to bind anything but loopback. See §6. */
  allowRemote: boolean;
}

export interface TelemetryConfig {
  /** Off unless explicitly enabled, and never when `CI` is set. §13. */
  enabled: boolean;
  /** Print what would be sent instead of sending it. */
  printOnly: boolean;
  /**
   * Where events would go. Deliberately `null` in v1 (Q4): telemetry is present
   * and provably inert, and a null endpoint makes the "sends nothing" claim a
   * structural fact rather than a promise.
   */
  endpoint: string | null;
}

export interface ServerConfig {
  /** Highest tier whose tools are registered at all. §8.1. */
  readonly maxTier: SafetyTier;
  /** Whether tools above Tier 0 may target a production org. §8.2. */
  readonly allowProductionWrite: boolean;
  readonly maxResponseTokens: number;
  /** Explicit org alias; `undefined` means "resolve the CLI default". §5. */
  readonly targetOrg: string | undefined;
  readonly apiVersion: string | undefined;
  /**
   * Root that `sourcePath`-style arguments are confined to (Q5). Absolute, and
   * defaults to the process working directory.
   */
  readonly projectDir: string;
  readonly transport: TransportConfig;
  readonly telemetry: TelemetryConfig;
}

export interface ParseConfigInput {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

/**
 * Parses CLI flags and environment into a `ServerConfig`.
 *
 * @throws ConfigError on an unknown flag, a missing value, an out-of-range
 *         number, or a non-loopback bind without `--allow-remote`.
 */
export function parseConfig(input: ParseConfigInput): ServerConfig {
  const { argv, env, cwd } = input;

  let allowWrite = false;
  let allowMutating = false;
  let allowProductionWrite = false;
  let maxResponseTokens = DEFAULT_MAX_RESPONSE_TOKENS;
  let targetOrg: string | undefined;
  let apiVersion: string | undefined;
  let projectDir: string | undefined;
  let http = false;
  let port = DEFAULT_HTTP_PORT;
  let host = DEFAULT_HTTP_HOST;
  let allowRemote = false;
  let telemetryFlag = false;
  let telemetryPrint = false;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined) continue;

    switch (flag) {
      case '--allow-write':
        allowWrite = true;
        break;
      case '--allow-mutating':
        allowMutating = true;
        break;
      case '--allow-production-write':
        allowProductionWrite = true;
        break;
      case '--http':
        http = true;
        break;
      case '--allow-remote':
        allowRemote = true;
        break;
      case '--telemetry':
        telemetryFlag = true;
        break;
      case '--telemetry-print':
        telemetryPrint = true;
        break;
      case '--max-response-tokens':
        maxResponseTokens = parseIntegerFlag(flag, argv[++index]);
        break;
      case '--port':
        port = parseIntegerFlag(flag, argv[++index]);
        break;
      case '--host':
        host = requireValue(flag, argv[++index]);
        break;
      case '--target-org':
        targetOrg = requireValue(flag, argv[++index]);
        break;
      case '--api-version':
        apiVersion = requireValue(flag, argv[++index]);
        break;
      case '--project-dir':
        projectDir = requireValue(flag, argv[++index]);
        break;
      default:
        throw new ConfigError(
          `Unknown flag "${flag}".`,
          'Run with --help to see the supported flags, or remove the flag.',
        );
    }
  }

  if (maxResponseTokens < MIN_MAX_RESPONSE_TOKENS || maxResponseTokens > MAX_MAX_RESPONSE_TOKENS) {
    throw new ConfigError(
      `--max-response-tokens must be between ${MIN_MAX_RESPONSE_TOKENS} and ${MAX_MAX_RESPONSE_TOKENS}; received ${maxResponseTokens}.`,
      `Pass --max-response-tokens ${DEFAULT_MAX_RESPONSE_TOKENS} (the default) or a value in range.`,
    );
  }
  // Zero is allowed and means "ask the operating system for a free port". The
  // server prints the port it was given, so an ephemeral bind is usable rather
  // than merely legal — and a scripted caller no longer has to guess a port
  // nothing else is holding.
  if (port < 0 || port > 65_535) {
    throw new ConfigError(
      `--port must be 0 or between 1 and 65535; received ${port}.`,
      `Pass --port ${DEFAULT_HTTP_PORT}, another free port, or --port 0 to let the OS choose one.`,
    );
  }

  // Refusing this is the point: the process holds an authenticated Salesforce
  // session and has no auth layer of its own (§6).
  if (http && !LOOPBACK_HOSTS.has(host) && !allowRemote) {
    throw new ConfigError(
      `Refusing to bind ${host}: this server holds an authenticated Salesforce session and has no authentication of its own, so exposing it on a network interface would hand the org to anyone who can reach the port.`,
      `Drop --host to bind ${DEFAULT_HTTP_HOST}, or pass --allow-remote as well if you have deliberately put your own authenticating proxy in front of it.`,
    );
  }

  // `--allow-production-write` without `--allow-write` cannot do anything. Say
  // so at startup rather than letting someone believe the org is writable.
  if (allowProductionWrite && !allowWrite) {
    throw new ConfigError(
      '--allow-production-write has no effect without --allow-write, so the server would still refuse every write.',
      'Pass --allow-write as well, or drop --allow-production-write.',
    );
  }

  // Same reasoning, one tier up. Refusing beats starting a server whose operator
  // believes anonymous Apex is enabled when no Tier 2 tool was registered.
  if (allowMutating && !allowWrite) {
    throw new ConfigError(
      '--allow-mutating has no effect without --allow-write, so no mutating tool would be registered.',
      'Pass --allow-write as well, or drop --allow-mutating.',
    );
  }

  return Object.freeze({
    maxTier: maxTierFor({ allowWrite, allowMutating }),
    allowProductionWrite,
    maxResponseTokens,
    targetOrg,
    apiVersion,
    projectDir: resolveProjectDir(projectDir, cwd),
    transport: Object.freeze({
      kind: http ? ('http' as const) : ('stdio' as const),
      port,
      host,
      allowRemote,
    }),
    telemetry: Object.freeze(resolveTelemetry({ telemetryFlag, telemetryPrint, env })),
  });
}

/**
 * The tier ceiling, which is the *only* thing that decides which tools exist.
 *
 * Written as a function rather than a nested conditional because the two flags
 * are cumulative and each step is a distinct decision: `--allow-write` admits
 * tools that touch a shared org resource without persisting, and
 * `--allow-mutating` admits tools that persist. Neither implies the other, and
 * `--allow-mutating` alone has already been refused above.
 */
function maxTierFor(input: { allowWrite: boolean; allowMutating: boolean }): SafetyTier {
  if (!input.allowWrite) return SafetyTier.Read;
  return input.allowMutating ? SafetyTier.Mutating : SafetyTier.SideEffecting;
}

/**
 * Telemetry is off unless explicitly asked for, and off in CI regardless — a CI
 * run is not a user, and counting it would make the numbers a lie as well as an
 * intrusion.
 */
function resolveTelemetry(input: {
  telemetryFlag: boolean;
  telemetryPrint: boolean;
  env: Readonly<Record<string, string | undefined>>;
}): TelemetryConfig {
  const askedFor = input.telemetryFlag || input.env['SF_MCP_TELEMETRY'] === '1';
  const inCi = input.env['CI'] !== undefined && input.env['CI'] !== '';

  return {
    enabled: askedFor && !inCi,
    printOnly: input.telemetryPrint,
    // Q4: present, and provably inert. No endpoint exists yet, and shipping one
    // that is unset by construction is the honest form of "sends nothing".
    endpoint: null,
  };
}

function resolveProjectDir(value: string | undefined, cwd: string): string {
  if (value === undefined) return resolve(cwd);
  return isAbsolute(value) ? resolve(value) : resolve(cwd, value);
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.startsWith('--')) {
    throw new ConfigError(
      `${flag} requires a value.`,
      `Pass a value after ${flag}, for example \`${flag} <value>\`.`,
    );
  }
  return value;
}

function parseIntegerFlag(flag: string, value: string | undefined): number {
  const text = requireValue(flag, value);
  // `Number()` rather than `parseInt`, so "3000abc" is rejected rather than
  // silently becoming 3000.
  const parsed = Number(text);
  if (!Number.isInteger(parsed)) {
    throw new ConfigError(
      `${flag} must be a whole number; received "${text}".`,
      `Pass an integer, for example \`${flag} ${DEFAULT_HTTP_PORT}\`.`,
    );
  }
  return parsed;
}
