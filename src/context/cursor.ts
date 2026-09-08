/**
 * Opaque continuation tokens. DESIGN.md §7.2.
 *
 * Self-describing and stateless, so HTTP mode needs no server-side store and a
 * restarted process can still honour a cursor a client is holding.
 *
 * A cursor is **not a secret**: it carries no credentials, and its SOQL state is
 * a `nextRecordsUrl` path on the org's own domain that is useless without the
 * session. It is bound to an org so that a cursor issued against a sandbox can
 * never silently page against production — the single most important check here.
 */

import { createHash } from 'node:crypto';

import { SfMcpError } from '../errors.js';

export const CURSOR_VERSION = 1;
/** Cursors older than this are refused; the underlying page is likely gone. */
export const CURSOR_MAX_AGE_MS = 15 * 60 * 1000;

export const CURSOR_KINDS = ['soql', 'metadata', 'fields', 'blob', 'steps'] as const;
export type CursorKind = (typeof CURSOR_KINDS)[number];

/**
 * SOQL paging state.
 *
 * `skipInBatch` exists because the token budget and the org's batch boundary do
 * not line up. A REST query returns up to 2,000 rows in one batch and gives us a
 * `nextRecordsUrl` for the batch *after* it — so if the budget stops us 120 rows
 * into a 2,000-row batch, resuming from `nextRecordsUrl` would silently skip
 * 1,880 rows. We therefore record the locator that *produced* the batch we
 * stopped inside (or `null`, meaning "re-run the original query", for the first
 * batch, which has no locator) plus how far into it we got.
 *
 * Re-fetching that batch costs one API call on resume. That is the price of
 * stateless cursors (§7.2), and it is cheaper than being wrong.
 */
export interface SoqlCursorState {
  /** Locator that produced the batch we stopped inside; `null` = re-run the query. */
  nextRecordsUrl: string | null;
  /** Rows already returned from that batch, to be skipped on resume. */
  skipInBatch: number;
  returnedSoFar: number;
  totalSize: number;
}

/** Metadata listing state: where we stopped in an ordered type list. */
export interface MetadataCursorState {
  typeIndex: number;
  itemIndex: number;
}

/** Field-listing state for a paged describe. */
export interface FieldsCursorState {
  fieldIndex: number;
}

/** Byte offset into a single oversized item (§7.1). */
export interface BlobCursorState {
  byteOffset: number;
  totalBytes: number;
  componentKey: string;
}

/** Position in a Flow's numbered step list. */
export interface StepsCursorState {
  stepIndex: number;
}

export interface CursorStateByKind {
  soql: SoqlCursorState;
  metadata: MetadataCursorState;
  fields: FieldsCursorState;
  blob: BlobCursorState;
  steps: StepsCursorState;
}

interface CursorPayload {
  /** Version. */
  v: number;
  /** Kind. */
  k: CursorKind;
  /** Org fingerprint: `sha256(orgId18).slice(0, 16)`. */
  o: string;
  /** Kind-specific state. */
  s: unknown;
  /** `sha256` of the originating request's normalized params. */
  h: string;
  /** Issued-at epoch milliseconds. */
  t: number;
}

export interface IssueCursorInput<K extends CursorKind> {
  kind: K;
  orgId18: string;
  state: CursorStateByKind[K];
  /** The originating tool arguments, minus `cursor` itself. */
  params: unknown;
  issuedAt: number;
}

export function issueCursor<K extends CursorKind>(input: IssueCursorInput<K>): string {
  const payload: CursorPayload = {
    v: CURSOR_VERSION,
    k: input.kind,
    o: orgFingerprint(input.orgId18),
    s: input.state,
    h: paramsHash(input.params),
    t: input.issuedAt,
  };
  return base64UrlEncode(JSON.stringify(payload));
}

export interface ParseCursorInput<K extends CursorKind> {
  cursor: string;
  expectedKind: K;
  orgId18: string;
  params: unknown;
  now: number;
}

/**
 * Decodes and validates a cursor.
 *
 * Order matters: the org check runs before the param and age checks, so a
 * cross-org cursor always reports `CURSOR_ORG_MISMATCH` rather than being
 * masked by a staleness error that would send the caller round the loop again.
 *
 * @throws SfMcpError `CURSOR_ORG_MISMATCH` when the cursor belongs to another org.
 * @throws SfMcpError `CURSOR_INVALID` for anything else — malformed, wrong
 *         version, wrong kind, changed parameters, or expired.
 */
export function parseCursor<K extends CursorKind>(
  input: ParseCursorInput<K>,
): CursorStateByKind[K] {
  const payload = decodePayload(input.cursor);

  if (payload.v !== CURSOR_VERSION) {
    throw invalidCursor(
      `This cursor was issued by a different version of sf-mcp (cursor version ${payload.v}, this build expects ${CURSOR_VERSION}).`,
    );
  }

  if (payload.o !== orgFingerprint(input.orgId18)) {
    throw new SfMcpError(
      'CURSOR_ORG_MISMATCH',
      'This cursor was issued against a different org. Continuing it here would page one org using another org’s position, so it is refused.',
      'Re-run the original query against this org without a cursor, then page with the cursor it returns.',
    );
  }

  if (payload.k !== input.expectedKind) {
    throw invalidCursor(
      `This cursor continues a "${payload.k}" listing, but it was passed to a "${input.expectedKind}" tool.`,
    );
  }

  if (payload.h !== paramsHash(input.params)) {
    throw invalidCursor(
      'The arguments changed since this cursor was issued, so continuing would mix results from two different queries.',
    );
  }

  const age = input.now - payload.t;
  if (age < 0 || age > CURSOR_MAX_AGE_MS) {
    throw invalidCursor(
      `This cursor is ${age < 0 ? 'dated in the future' : `${Math.round(age / 60000)} minutes old`}; cursors expire after ${CURSOR_MAX_AGE_MS / 60000} minutes.`,
    );
  }

  return payload.s as CursorStateByKind[K];
}

/** `sha256(orgId18).slice(0, 16)` — stable, and reveals nothing about the org. */
export function orgFingerprint(orgId18: string): string {
  return createHash('sha256').update(orgId18).digest('hex').slice(0, 16);
}

/**
 * Hash of the request parameters, over a canonical serialization so that key
 * order in the client's JSON cannot change the hash.
 */
export function paramsHash(params: unknown): string {
  return createHash('sha256').update(canonicalJson(params)).digest('hex').slice(0, 32);
}

/**
 * Deterministic JSON: object keys sorted at every depth. Arrays keep their order
 * because their order is meaningful.
 */
export function canonicalJson(value: unknown): string {
  const canonical = canonicalize(value);
  // `JSON.stringify(undefined)` is `undefined` at runtime despite the lib types.
  return canonical === undefined ? 'null' : JSON.stringify(canonical);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    // `undefined` members vanish under JSON.stringify anyway; dropping them here
    // keeps `{a: undefined}` and `{}` hashing identically, which is what a
    // caller means by "the same parameters".
    if (source[key] === undefined) continue;
    sorted[key] = canonicalize(source[key]);
  }
  return sorted;
}

function decodePayload(cursor: string): CursorPayload {
  let decoded: string;
  try {
    decoded = base64UrlDecode(cursor);
  } catch (cause) {
    throw invalidCursor('This cursor is not valid base64url.', cause);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch (cause) {
    throw invalidCursor('This cursor does not decode to JSON.', cause);
  }

  if (!isCursorPayload(parsed)) {
    throw invalidCursor('This cursor is missing required fields.');
  }
  return parsed;
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['v'] === 'number' &&
    typeof record['k'] === 'string' &&
    typeof record['o'] === 'string' &&
    typeof record['h'] === 'string' &&
    typeof record['t'] === 'number' &&
    's' in record
  );
}

function invalidCursor(detail: string, cause?: unknown): SfMcpError {
  return new SfMcpError(
    'CURSOR_INVALID',
    detail,
    'Re-run the original query without a cursor.',
    cause,
  );
}

function base64UrlEncode(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function base64UrlDecode(text: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new Error('contains characters outside the base64url alphabet');
  }
  return Buffer.from(text, 'base64url').toString('utf8');
}
