/**
 * The shared tool runtime. DESIGN.md §4, §7.
 *
 * Every tool in this server is a *body* that returns items; this file is the
 * only place that turns a body into an MCP result. That is deliberate: the rule
 * the whole design rests on —
 *
 * > No tool response may exceed its token budget. Ever.
 *
 * — is enforced once, here, rather than nine times with nine chances to forget.
 * A tool cannot opt out of the budget, because it never builds its own response.
 *
 * The same applies to errors: a body throws `SfMcpError` and this file renders
 * the `code`/`message`/`remediation` triple the model acts on. No tool formats
 * its own error text, so they all read the same way.
 */

import { z, type ZodRawShape, type ZodTypeAny } from 'zod';

import type { ServerConfig } from '../config.js';
import {
  BudgetedWriter,
  estimateTokens,
  estimateTokensOfJson,
  utf8Bytes,
} from '../context/budget.js';
import { classifyOrgError, isSfMcpError, SfMcpError } from '../errors.js';
import type { SafetyTier } from '../safety/tiers.js';
import type { OrgConnection, OrgLimit, OrgProvider } from '../salesforce/orgProvider.js';
import { INERT_INVOCATION, type ToolDefinition, type ToolInvocation } from '../server/registry.js';
import type { ToolResult } from '../server/registry.js';
import type { Telemetry } from '../telemetry/telemetry.js';
import type { Envelope, EnvelopeMeta, OrgIdentity, OrgSummary, TruncationNote } from '../types.js';
import { TtlCache } from '../util/ttlCache.js';

/**
 * Longest hint a tool may emit, in characters.
 *
 * The budget reserve is computed against this, so it is an upper bound rather
 * than a style guide: a longer hint would make the reserve an under-estimate.
 * A unit test asserts every hint this server produces fits.
 */
export const MAX_HINT_CHARS = 480;

/**
 * Bytes reserved for a cursor in the budget calculation.
 *
 * A real cursor is base64url over a JSON payload of roughly 200–300 bytes; 768
 * is comfortably above anything this server issues, and being wrong in the
 * generous direction only costs a few rows.
 */
export const CURSOR_RESERVE_BYTES = 768;

/**
 * Longest narrative string a tool may put inside `data` — a `nextStep`, a
 * one-line summary.
 *
 * Same role as {@link MAX_HINT_CHARS}: tools that reserve room for their
 * non-page fields reserve against this number, so it has to be an upper bound
 * rather than a style guide. `clampNextStep` in `common.ts` enforces it.
 */
export const MAX_NEXT_STEP_CHARS = 400;

/** Static telemetry fields, resolved once at startup and never per call. */
export interface TelemetryIdentity {
  installId: string;
  version: string;
  nodeMajor: number;
  platform: string;
}

/**
 * Process-lifetime caches, injected rather than module-scoped.
 *
 * `limits` is written by `org_limits` and the `org://limits` resource, and only
 * ever *read* by other tools. No tool spends an API call fetching limits it did
 * not need — `meta.limitsRemaining` appears when the number is already known and
 * is absent when it is not, which is more honest than a stale guess.
 */
export interface ToolCaches {
  /** `alias` → the org's `/limits` payload. 60s TTL (§10). */
  limits: TtlCache<Readonly<Record<string, OrgLimit>>>;
  /** `alias\u0000type` → that type's `listMetadata` rows. 5 min TTL (§7.5). */
  metadataListings: TtlCache<readonly unknown[]>;
  /** `alias\u0000resource` → a rendered resource payload. */
  resources: TtlCache<unknown>;
}

export const LIMITS_TTL_MS = 60_000;
export const METADATA_LISTING_TTL_MS = 5 * 60_000;
export const RESOURCE_TTL_MS = 60_000;

export function createToolCaches(now: () => number = Date.now): ToolCaches {
  return {
    limits: new TtlCache({ ttlMs: LIMITS_TTL_MS, now }),
    metadataListings: new TtlCache({ ttlMs: METADATA_LISTING_TTL_MS, now }),
    resources: new TtlCache({ ttlMs: RESOURCE_TTL_MS, now }),
  };
}

export interface ToolContext {
  orgProvider: OrgProvider;
  config: ServerConfig;
  telemetry: Telemetry;
  identity: TelemetryIdentity;
  caches: ToolCaches;
  /** Injected so cursor issue/expiry is deterministic under test. */
  now: () => number;
  /**
   * Injected alongside `now` so a backoff curve is deterministic under test.
   *
   * Nothing in this server calls `setTimeout` outside `polling.ts`'s
   * `realSleep`, which means a test can walk a two-minute poll in microseconds
   * and assert the exact delay sequence rather than trusting one.
   */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** One resolved org, as a tool body sees it. */
export interface OrgSession {
  connection: OrgConnection;
  summary: OrgSummary;
  orgId18: string;
  /**
   * The full identity, for the gates that need more than the summary carries.
   *
   * Read-only data, so a Tier 0 body seeing it grants nothing: knowing an org is
   * production is exactly what a read tool should be able to say out loud.
   */
  identity: OrgIdentity;
}

/** What a tool body returns. The runtime turns this into the wire format. */
export interface ToolOutcome<T> {
  data: T;
  truncation: TruncationNote | null;
  /** API calls this body consumed. Counted, not estimated. */
  apiCalls: number;
  /**
   * The page items inside `data`, and how to put a shorter list back.
   *
   * The runtime re-proves the serialized envelope fits, and if it does not it
   * has to shed something. Without these it could only drop `data` itself,
   * which would answer with `null` — strictly worse than a short page. With
   * them it drops whole trailing items, so the page stays a valid prefix and
   * the cursor that continues it stays correct.
   *
   * Optional only for tools whose `data` has no list in it.
   */
  items?: readonly unknown[];
  withItems?: (items: readonly unknown[]) => T;
}

/**
 * Builds a `ToolOutcome` whose page items the runtime can shed.
 *
 * `key` names the array inside `data` that holds the page. Every tool that
 * returns a list uses this rather than assembling the outcome by hand, so the
 * runtime's fit-proof can always drop a trailing item instead of having to
 * refuse — one helper rather than nine chances to forget.
 */
export function pageOutcome<T extends Record<string, unknown>>(
  data: T,
  key: keyof T & string,
  truncation: TruncationNote | null,
  apiCalls: number,
): ToolOutcome<T> {
  const items = data[key];
  return {
    data,
    truncation,
    apiCalls,
    items: Array.isArray(items) ? (items as readonly unknown[]) : [],
    withItems: (kept) => ({ ...data, [key]: kept }),
  };
}

export interface ToolBodyInput<A> {
  args: A;
  org: OrgSession;
  ctx: ToolContext;
  /**
   * The request this call is serving: a cancellation signal and a bounded
   * progress channel. Every Tier 0 tool ignores it — they answer in one call —
   * and the long-running Tier 1 tools use both.
   */
  invocation: ToolInvocation;
}

export interface ToolSpec<S extends ZodRawShape> {
  name: string;
  tier: SafetyTier;
  title?: string;
  /** The model-facing API surface (§9.1), not documentation. */
  description: string;
  schema: S;
  /**
   * Which argument names the org this call runs against. Defaults to
   * `targetOrg`, which is the convention for every tool but `diff_orgs` — there
   * `targetOrg` means "the org to compare against" and the call itself runs
   * against `sourceOrg`. Declaring it beats having the runtime guess, and it is
   * what keeps `meta.org` describing the org the answer is about.
   */
  orgArg?: string;
  body: (input: ToolBodyInput<z.infer<z.ZodObject<S>>>) => Promise<ToolOutcome<unknown>>;
}

/**
 * Resolves the org a call should run against.
 *
 * An explicit `targetOrg` argument beats the server's `--target-org`, and
 * neither ever falls back to "the default org" once one was named — a typo'd
 * alias is an error, not a silent redirect to production (§5).
 */
export async function resolveSession(
  ctx: ToolContext,
  requestedAlias: string | undefined,
): Promise<OrgSession> {
  const resolved = await ctx.orgProvider.getConnection(requestedAlias ?? ctx.config.targetOrg);
  return {
    connection: resolved.connection,
    orgId18: resolved.identity.orgId18,
    identity: resolved.identity,
    summary: {
      alias: resolved.alias,
      username: resolved.connection.username,
      instanceUrl: resolved.connection.instanceUrl,
      isProduction: resolved.identity.isProduction,
      assumedProduction: resolved.identity.assumedProduction,
    },
  };
}

/**
 * Tokens that must be left for everything that is not the item list.
 *
 * Computed against a deliberately **maximal** meta — every count at the largest
 * integer JavaScript represents exactly, a cursor at {@link CURSOR_RESERVE_BYTES},
 * a hint at {@link MAX_HINT_CHARS} —
 * so the figure is a genuine upper bound rather than a typical case. Reserving
 * too much costs a handful of rows; reserving too little breaks the one rule
 * this server exists to keep.
 */
export function metaReserveTokens(org: OrgSummary): number {
  const worstCase: EnvelopeMeta = {
    org,
    truncation: {
      returned: Number.MAX_SAFE_INTEGER,
      withheld: Number.MAX_SAFE_INTEGER,
      reason: 'token-budget',
      cursor: 'x'.repeat(CURSOR_RESERVE_BYTES),
      hint: 'x'.repeat(MAX_HINT_CHARS),
    },
    apiCalls: 9_999_999,
    limitsRemaining: { apiRequests: { used: 9_999_999_999, max: 9_999_999_999 } },
  };
  // `{"data":,"meta":}` plus the data container itself; measured rather than
  // guessed, by serialising the envelope with an empty data object.
  return estimateTokens({ data: {}, meta: worstCase });
}

/**
 * A writer sized for one tool call: the response budget, minus the reserve.
 *
 * `extraReserveTokens` is for everything a tool puts in `data` **besides** the
 * page — a status summary, a `nextStep`. {@link metaReserveTokens} covers `meta`
 * and an *empty* `data` object, so without this those fields sit on top of a
 * writer that already believes it filled the budget. The runtime's fit-proof
 * then sheds trailing items, and for a cursor-paged tool that is not a cosmetic
 * loss: the cursor was computed from the longer page, so the shed rows are
 * skipped on the next page and vanish from the walk entirely.
 *
 * Found by the `run_apex_tests` round-trip test, which walked a 400-failure list
 * and got 384 back.
 *
 * @throws SfMcpError when the reserve leaves no room at all, which means the
 *         configured budget is too small to hold even an empty answer.
 */
export function createWriter<T>(
  ctx: ToolContext,
  org: OrgSummary,
  extraReserveTokens = 0,
): BudgetedWriter<T> {
  const reserve = metaReserveTokens(org) + Math.max(0, extraReserveTokens);
  if (reserve >= ctx.config.maxResponseTokens) {
    throw new SfMcpError(
      'RESULT_TOO_LARGE',
      `The response budget of ${ctx.config.maxResponseTokens} tokens is smaller than the ${reserve} tokens this server needs for the result envelope alone, so no answer of any size would fit.`,
      'Restart the server with a larger --max-response-tokens, for example --max-response-tokens 6000.',
    );
  }
  return new BudgetedWriter<T>({
    maxTokens: ctx.config.maxResponseTokens,
    reserveTokens: reserve,
  });
}

/**
 * Builds one tool result and proves it fits.
 *
 * The proof is a second, independent pass: the writer's reserve is an upper
 * bound by construction, so the drop loop below should never run. It exists
 * because "should never" is not "cannot", and a response that silently exceeds
 * the budget is the one failure this server must not have. Dropping is
 * structural — whole items leave the array — so the payload stays valid JSON.
 */
export function finalizeEnvelope<T>(input: {
  items: readonly T[];
  /** Rebuilds `data` from whatever survived the fit check. */
  toData: (items: readonly T[]) => unknown;
  /**
   * Whether shedding items is meaningful. False when `items` is really one
   * indivisible `data` blob, in which case an over-budget envelope is refused
   * instead of being emptied.
   */
  droppable?: boolean;
  truncation: TruncationNote | null;
  org: OrgSummary;
  apiCalls: number;
  limitsRemaining?: { apiRequests: { used: number; max: number } } | undefined;
  maxTokens: number;
}): { envelope: Envelope<unknown>; text: string } {
  let items = [...input.items];
  let truncation = input.truncation;
  const droppable = input.droppable ?? true;
  /** Items the fit-proof itself shed, as opposed to those the body withheld. */
  let dropped = 0;

  for (;;) {
    const envelope = compose(items);
    const text = JSON.stringify(envelope);
    // Measured on the serialized bytes, which is what reaches the model — and
    // is the same scale `BudgetedWriter` counts in. See `estimateTokensOfJson`.
    if (estimateTokensOfJson(text) <= input.maxTokens) {
      return { envelope, text };
    }
    if (items.length === 0 || !droppable) {
      // Nothing left to shed. Refusing is the only honest move: an envelope
      // with `data: null` and a truncation note reads as "the org had nothing",
      // which is a wrong answer rather than a missing one.
      throw new SfMcpError(
        'RESULT_TOO_LARGE',
        `This result does not fit in the response budget of ${input.maxTokens} tokens even after everything that could be withheld was withheld.`,
        'Narrow the request — fewer fields, fewer components, a WHERE clause — or restart the server with a larger --max-response-tokens.',
      );
    }
    // Drop from the tail so the page stays a prefix of the result. The cursor
    // does *not* stay correct — it was computed for the longer page — which is
    // why `widenTruncation` removes it.
    items = items.slice(0, items.length - 1);
    dropped += 1;
    truncation = widenTruncation(input.truncation, dropped);
  }

  function compose(current: readonly T[]): Envelope<unknown> {
    const meta: EnvelopeMeta = {
      org: input.org,
      truncation,
      apiCalls: input.apiCalls,
      ...(input.limitsRemaining === undefined ? {} : { limitsRemaining: input.limitsRemaining }),
    };
    return { data: input.toData(current), meta };
  }
}

/**
 * Records one more withheld item on an existing note, or opens one.
 *
 * A note that appears only because the fit check dropped something still has to
 * carry a `hint`: `meta.truncation` is what a model reads to decide whether the
 * answer is complete, and a note without a next step is a dead end.
 *
 * **The cursor is dropped, always.** A tool's cursor describes the page the tool
 * built; once the fit-proof has shed the tail of that page, continuing from it
 * would skip exactly the rows that were shed — silently, and with a `withheld`
 * count that says everything is accounted for. A page that cannot be resumed
 * correctly must say so rather than hand back a cursor that loses rows. Tools
 * reserve room for their non-page `data` precisely so this never fires; if it
 * does, "re-run the request" is the only honest instruction left.
 */
function widenTruncation(note: TruncationNote | null, extra: number): TruncationNote {
  const dropped = `The response budget was reached after this page was assembled, so ${extra} further item(s) were dropped and this page cannot be continued with a cursor. Re-run the request with a narrower filter, or raise --max-response-tokens.`;

  if (note === null) {
    return { returned: 0, withheld: extra, reason: 'token-budget', cursor: null, hint: dropped };
  }
  return {
    ...note,
    returned: Math.max(0, note.returned - extra),
    withheld: note.withheld === 'unknown' ? 'unknown' : note.withheld + extra,
    cursor: null,
    hint: dropped,
  };
}

/**
 * Validates arguments against the tool's own schema before the body sees them.
 *
 * The MCP SDK validates too, but the handler is the seam every other caller —
 * tests, resources, a future transport — goes through. Validating here means a
 * declared limit such as "at most 25 components" is enforced by the tool rather
 * than by whoever happens to be calling it.
 */
function parseArgs<S extends ZodRawShape>(
  spec: ToolSpec<S>,
  rawArgs: Record<string, unknown>,
): z.infer<z.ZodObject<S>> {
  const parsed = z.object(spec.schema).safeParse(rawArgs);
  if (parsed.success) return parsed.data;

  const first = parsed.error.issues[0];
  const where = first === undefined || first.path.length === 0 ? 'arguments' : first.path.join('.');
  throw new SfMcpError(
    'INVALID_ARGUMENT',
    `${where}: ${first?.message ?? 'the arguments did not match this tool’s input schema'}`,
    'Correct the argument and call again. The tool’s input schema names every accepted field and its limits.',
  );
}

/**
 * Turns a spec into a registrable tool. *
 * Everything cross-cutting happens here — org resolution, error rendering,
 * telemetry, and the final budget proof — so a tool body is only ever about its
 * own subject matter.
 */
export function defineTool<S extends ZodRawShape>(
  ctx: ToolContext,
  spec: ToolSpec<S>,
): ToolDefinition {
  return {
    name: spec.name,
    tier: spec.tier,
    ...(spec.title === undefined ? {} : { title: spec.title }),
    description: spec.description,
    inputSchema: spec.schema,
    handler: async (
      rawArgs: Record<string, unknown>,
      invocation: ToolInvocation = INERT_INVOCATION,
    ): Promise<ToolResult> => {
      const startedAt = ctx.now();
      let orgId18: string | null = null;
      let truncated = false;

      try {
        const args = parseArgs(spec, rawArgs);
        const requested = readOrgArg(rawArgs, spec.orgArg ?? 'targetOrg');
        const org = await resolveSession(ctx, requested);
        orgId18 = org.orgId18;

        const outcome = await spec.body({ args, org, ctx, invocation });
        truncated = outcome.truncation !== null;

        const limits = readCachedLimits(ctx, org.summary.alias);
        const hasItems = outcome.items !== undefined && outcome.withItems !== undefined;
        const { text } = finalizeEnvelope({
          // When the body declared its page items, the fit check sheds whole
          // trailing items. When it did not, `data` is treated as one indivisible
          // item — and an oversized one is refused rather than nulled.
          items: hasItems ? (outcome.items as readonly unknown[]) : [outcome.data],
          toData: hasItems
            ? (items) => (outcome.withItems as (items: readonly unknown[]) => unknown)(items)
            : (items) => items[0],
          droppable: hasItems,
          truncation: outcome.truncation,
          org: org.summary,
          apiCalls: outcome.apiCalls,
          limitsRemaining: limits,
          maxTokens: ctx.config.maxResponseTokens,
        });

        record(ctx, spec.name, 'ok', null, startedAt, truncated, orgId18);
        return { content: [{ type: 'text', text }] };
      } catch (cause) {
        const error = toSfMcpError(cause);
        record(ctx, spec.name, 'error', error.code, startedAt, truncated, orgId18);
        return {
          content: [{ type: 'text', text: error.toModelText() }],
          isError: true,
        };
      }
    },
  };
}

/**
 * The org alias is read from the raw arguments rather than the parsed ones so
 * that org resolution — and therefore the error a caller sees for a bad alias —
 * does not depend on the rest of the schema validating first.
 */
function readOrgArg(rawArgs: Record<string, unknown>, argName: string): string | undefined {
  const value = rawArgs[argName];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readCachedLimits(
  ctx: ToolContext,
  alias: string,
): { apiRequests: { used: number; max: number } } | undefined {
  const limits = ctx.caches.limits.get(alias);
  const daily = limits?.['DailyApiRequests'];
  if (daily === undefined) return undefined;
  return { apiRequests: { used: daily.Max - daily.Remaining, max: daily.Max } };
}

/**
 * Anything a body throws becomes an `SfMcpError` before it reaches a model.
 *
 * A raw `Error` here would put a stack trace or a jsforce internal message in
 * front of the model, which is both a leak and useless to act on.
 */
export function toSfMcpError(cause: unknown): SfMcpError {
  if (isSfMcpError(cause)) return cause;
  // The org's own error code decides whether this is "fix your argument",
  // "no such thing", "not permitted" or "the org is unwell" — see
  // `classifyOrgError`. Before it, all four rendered as "retry".
  const classified = classifyOrgError(cause);
  return new SfMcpError(classified.code, classified.message, classified.remediation, cause);
}

function record(
  ctx: ToolContext,
  toolName: string,
  outcome: 'ok' | 'error',
  errorCode: SfMcpError['code'] | null,
  startedAt: number,
  truncated: boolean,
  orgId18: string | null,
): void {
  ctx.telemetry.record({
    ...ctx.identity,
    toolName,
    outcome,
    errorCode,
    durationMs: ctx.now() - startedAt,
    truncated,
    orgId18,
  });
}

/**
 * Estimated bytes a value costs inside a page. Exported for the tools that must
 * decide between "this item fits" and the blob-cursor path (§7.1 row 7).
 */
export function itemBytes(value: unknown): number {
  // `JSON.stringify(undefined)` returns `undefined` even though its type says
  // `string`, so the empty case is a branch rather than a `??`.
  if (value === undefined) return utf8Bytes('null');
  return utf8Bytes(JSON.stringify(value));
}

/** Narrowing helper for schema shapes that all tools share. */
export type { ZodTypeAny };
