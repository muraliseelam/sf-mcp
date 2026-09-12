/**
 * Schema fragments and truncation notes shared by every tool.
 *
 * Parameter descriptions are held to the same standard as tool descriptions
 * (§9.1): they always state the default and the ceiling, because a model that
 * knows `maxRows` is capped at 2,000 will not ask for 50,000 and then reason
 * about why it did not get it.
 */

import { z } from 'zod';

import { issueCursor, type CursorKind, type CursorStateByKind } from '../context/cursor.js';
import type { TruncationNote, TruncationReason } from '../types.js';
import { MAX_HINT_CHARS, MAX_NEXT_STEP_CHARS } from './runtime.js';

export const targetOrgSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Org alias or username. Defaults to the server\u2019s --target-org, then to the Salesforce CLI target-org. An alias that is not authenticated is an error; it never falls back to the default org.',
  );

/**
 * The Tier 2 confirmation argument. §8.5.
 *
 * The description is written for the *model*, and it says the two things a model
 * gets wrong here: that omitting the token is how you ask what would happen —
 * not an error — and that the token is spent by the call it is presented to. A
 * model that thinks a token is reusable will retry a refused confirmation
 * instead of previewing again.
 */
export const confirmationTokenSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Omit this to preview: the call returns a plan of exactly what would happen, executes nothing, and hands back a confirmationToken. Pass that token back — unchanged, with the same arguments, against the same org — to execute. A token is valid for one call and five minutes, and is refused if anything about the plan has changed since you previewed it. Show the plan to the user before confirming.',
  );

export const cursorSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Continuation token from a previous call\u2019s meta.truncation.cursor. Only valid for the same org and the same arguments, and it expires after 15 minutes. Narrowing the request is almost always better than paging.',
  );

/**
 * Builds the note that goes in `meta.truncation`.
 *
 * The hint is clamped to {@link MAX_HINT_CHARS} because the budget reserve is
 * computed against that number. Clamping rather than throwing: an over-long hint
 * is a text bug, and failing a tool call over it would turn a cosmetic problem
 * into an outage. A unit test asserts no hint this server writes needs clamping.
 */
export function truncationNote(input: {
  returned: number;
  withheld: number | 'unknown';
  reason: TruncationReason;
  cursor: string | null;
  hint: string;
}): TruncationNote {
  return {
    returned: input.returned,
    withheld: input.withheld,
    reason: input.reason,
    cursor: input.cursor,
    hint:
      input.hint.length > MAX_HINT_CHARS
        ? `${input.hint.slice(0, MAX_HINT_CHARS - 1)}\u2026`
        : input.hint,
  };
}

/**
 * Clamps a narrative `data` field to {@link MAX_NEXT_STEP_CHARS}.
 *
 * Same contract as the hint clamp above, and for a stronger reason: tools
 * reserve budget for their non-page `data` against this number, so a longer
 * string would make that reserve an under-estimate — and an under-estimate is
 * how a paged walk loses rows (see `createWriter`).
 */
export function clampNextStep(text: string): string {
  return text.length > MAX_NEXT_STEP_CHARS ? `${text.slice(0, MAX_NEXT_STEP_CHARS - 1)}…` : text;
}

/**
 * Issues a cursor bound to this org and this exact argument set.
 *
 * `cursor` is stripped from the parameters before hashing, so page two hashes
 * the same as page one; every other argument is included, which is what makes a
 * changed `WHERE` clause invalidate the cursor rather than silently mixing two
 * result sets.
 */
export function cursorFor<K extends CursorKind>(input: {
  kind: K;
  orgId18: string;
  state: CursorStateByKind[K];
  args: Record<string, unknown>;
  now: number;
}): string {
  const params = cursorParams(input.args);
  return issueCursor({
    kind: input.kind,
    orgId18: input.orgId18,
    state: input.state,
    params,
    issuedAt: input.now,
  });
}

/** Parameters a cursor is bound to: everything except the cursor itself. */
export function cursorParams(args: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...args };
  delete rest['cursor'];
  return rest;
}

/** `"12 of 400"` / `"12 of an unknown total"`, for hint text. */
export function describeWithheld(withheld: number | 'unknown'): string {
  return withheld === 'unknown' ? 'An unknown number of further items' : `${withheld} more`;
}
