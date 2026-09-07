/**
 * The telemetry event. DESIGN.md §13.
 *
 * The privacy guarantee is enforced **by construction**, not by review: the
 * event is a closed struct of primitives with no free-text field, and
 * `buildEvent` accepts only the inputs below. There is no code path that can put
 * a SOQL string, an object name, a username or an error message into an event,
 * because no function here takes one.
 *
 * `TELEMETRY_FIELDS` is the allowlist a test asserts the serialized event
 * against, so adding a field without also deciding it is safe fails the build.
 */

import { createHash } from 'node:crypto';

import type { SfMcpErrorCode } from '../errors.js';

export const DURATION_BUCKETS = ['<1s', '<5s', '<30s', '30s+'] as const;
export type DurationBucket = (typeof DURATION_BUCKETS)[number];

export const TELEMETRY_OUTCOMES = ['ok', 'error'] as const;
export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number];

export interface TelemetryEvent {
  /** Random UUIDv4, created only after opt-in. */
  installId: string;
  /** sf-mcp version. */
  version: string;
  /** Node major only, e.g. `20`. Not the full version string. */
  nodeMajor: number;
  /** `process.platform`, e.g. `darwin`. */
  platform: string;
  /** Tool name from our own closed registry — never caller-supplied text. */
  toolName: string;
  outcome: TelemetryOutcome;
  /** Code from the closed enum in §4.1, or `null` on success. */
  errorCode: SfMcpErrorCode | null;
  durationBucket: DurationBucket;
  truncated: boolean;
  /**
   * `sha256(orgId18 + installId).slice(0, 16)`, or `null` when no org was
   * resolved. Salting with the install id means the same org produces a
   * *different* hash on a different install, so "how many distinct orgs does
   * this install touch" is answerable while correlating one org across users is
   * not. That is the honest version of what one-way hashing is meant to buy.
   */
  orgHash: string | null;
}

/** The complete set of keys an event may have. Asserted by test. */
export const TELEMETRY_FIELDS: readonly (keyof TelemetryEvent)[] = [
  'installId',
  'version',
  'nodeMajor',
  'platform',
  'toolName',
  'outcome',
  'errorCode',
  'durationBucket',
  'truncated',
  'orgHash',
];

export interface BuildEventInput {
  installId: string;
  version: string;
  nodeMajor: number;
  platform: string;
  toolName: string;
  outcome: TelemetryOutcome;
  errorCode: SfMcpErrorCode | null;
  durationMs: number;
  truncated: boolean;
  /** Raw org id; hashed here and never stored. */
  orgId18: string | null;
}

export function buildEvent(input: BuildEventInput): TelemetryEvent {
  return {
    installId: input.installId,
    version: input.version,
    nodeMajor: input.nodeMajor,
    platform: input.platform,
    toolName: input.toolName,
    outcome: input.outcome,
    errorCode: input.errorCode,
    durationBucket: bucketDuration(input.durationMs),
    truncated: input.truncated,
    orgHash: input.orgId18 === null ? null : hashOrg(input.orgId18, input.installId),
  };
}

/**
 * Duration as a bucket, never a number. A precise duration is a weak fingerprint
 * and answers no question a bucket does not.
 */
export function bucketDuration(durationMs: number): DurationBucket {
  if (durationMs < 1_000) return '<1s';
  if (durationMs < 5_000) return '<5s';
  if (durationMs < 30_000) return '<30s';
  return '30s+';
}

export function hashOrg(orgId18: string, installId: string): string {
  return createHash('sha256').update(`${orgId18}${installId}`).digest('hex').slice(0, 16);
}

/**
 * Reduces an event to exactly the allowed keys.
 *
 * Belt and braces for a struct that is already closed: if a future refactor
 * makes an event carry an extra property, this drops it before it can leave the
 * process, and the allowlist test fails so somebody has to look at it.
 */
export function serializeEvent(event: TelemetryEvent): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const field of TELEMETRY_FIELDS) {
    output[field] = event[field];
  }
  return output;
}
