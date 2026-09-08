/**
 * The context bound. DESIGN.md §7.1.
 *
 * > No tool response may exceed its token budget. Ever. There is no code path
 * > that serializes an unbounded collection.
 *
 * Enforcement is **structural, not a post-hoc string trim**: a builder offers
 * items one at a time to a `BudgetedWriter`, which refuses the one that would
 * breach the cap and records it as withheld. Slicing a serialized string would
 * produce syntactically broken JSON, which is a worse failure than truncation.
 */

/**
 * Bytes per token. Deliberately pessimistic for JSON — a lower number would
 * over-estimate tokens and truncate early, which is the safe direction. The
 * measured ratio against a real describe/query corpus goes in the README once
 * `test/bench` has produced it; no number is claimed before it is measured.
 */
export const BYTES_PER_TOKEN = 3.4;

export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Token estimate for any JSON-serializable value.
 *
 * @throws TypeError if the value cannot be serialized (circular reference). The
 *         caller has a bug; masking it with a guessed size would hide it.
 */
export function estimateTokens(value: unknown): number {
  return estimateTokensFromBytes(utf8Bytes(toJson(value)));
}

/**
 * Token estimate for text that has **already been serialized**.
 *
 * Not the same as `estimateTokens(text)`, and the difference is a trap worth
 * naming: `estimateTokens` treats its argument as a value to be serialized, so
 * handing it a JSON string measures that string *re-encoded as a JSON string* —
 * every `"` becomes `\"`, and a JSON payload is roughly a tenth quotes. The
 * response that reaches the model is the text itself, so this is the measure the
 * budget is a promise about.
 *
 * Using the wrong one made `finalizeEnvelope`'s fit-proof about 10% stricter
 * than `BudgetedWriter`'s own accounting, so the drop loop fired on pages that
 * genuinely fitted — and until the cursor fix that meant a paged walk lost rows.
 */
export function estimateTokensOfJson(text: string): number {
  return estimateTokensFromBytes(utf8Bytes(text));
}

/**
 * `JSON.stringify` really returns `undefined` for `undefined`, functions and
 * symbols, whatever the lib types promise. None of those is a valid payload
 * here, so each is measured as `null` — which is exactly what it would serialize
 * to as an array element.
 */
function toJson(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  return JSON.stringify(value);
}

export interface BudgetedWriterOptions {
  /** Total budget for the whole response, in tokens. */
  maxTokens: number;
  /**
   * Tokens set aside for the envelope's `meta` and the surrounding JSON
   * structure, so the *serialized response* stays within `maxTokens` rather than
   * just the item array.
   */
  reserveTokens?: number;
}

/**
 * The `[` and `]` that wrap a serialized array.
 *
 * Counted from the start rather than ignored: without them a page that fills the
 * budget exactly serializes two bytes over it, which is a breach of the one rule
 * this class exists to enforce. Found by the property test, not by inspection.
 */
const CONTAINER_BYTES = 2;

/**
 * Accumulates items while they fit, and reports exactly what did not.
 *
 * Byte-accurate rather than summing per-item token estimates: rounding each item
 * up separately would drift, and the drift is always in the direction of
 * claiming more room than exists.
 */
export class BudgetedWriter<T> {
  private readonly maxBytes: number;
  private readonly baseBytes: number;
  private readonly collected: T[] = [];
  private usedBytes: number;
  private withheldCount = 0;

  constructor(options: BudgetedWriterOptions) {
    if (!Number.isFinite(options.maxTokens) || options.maxTokens <= 0) {
      throw new RangeError(
        `BudgetedWriter needs a positive maxTokens; received ${String(options.maxTokens)}.`,
      );
    }
    const reserve = options.reserveTokens ?? 0;
    if (reserve < 0) {
      throw new RangeError(`reserveTokens cannot be negative; received ${reserve}.`);
    }
    this.maxBytes = Math.floor(options.maxTokens * BYTES_PER_TOKEN);
    this.baseBytes = Math.ceil(reserve * BYTES_PER_TOKEN) + CONTAINER_BYTES;
    this.usedBytes = this.baseBytes;
  }

  /**
   * Offers one item.
   *
   * @returns `true` when the item was kept, `false` when it would have breached
   *          the budget. A `false` is final for this writer: callers stop and
   *          issue a cursor rather than trying smaller items, because a page
   *          that skips an item and keeps a later one is not resumable.
   */
  tryPush(item: T): boolean {
    const cost = this.costOf(item);
    if (this.usedBytes + cost > this.maxBytes) {
      this.withheldCount += 1;
      return false;
    }
    this.usedBytes += cost;
    this.collected.push(item);
    return true;
  }

  /**
   * Whether an item could ever fit in an empty writer of this size. Callers use
   * this to choose the blob-cursor path (§7.1) over an empty page, so a single
   * oversized item does not look like "no results".
   */
  fitsAlone(item: T): boolean {
    return this.baseBytes + utf8Bytes(toJson(item)) <= this.maxBytes;
  }

  /** Records items the caller never offered, e.g. a known remaining total. */
  noteWithheld(count: number): void {
    if (count < 0) throw new RangeError(`Withheld count cannot be negative; received ${count}.`);
    this.withheldCount += count;
  }

  get items(): readonly T[] {
    return this.collected;
  }

  get returned(): number {
    return this.collected.length;
  }

  get withheld(): number {
    return this.withheldCount;
  }

  get usedTokens(): number {
    return estimateTokensFromBytes(this.usedBytes);
  }

  get remainingTokens(): number {
    return estimateTokensFromBytes(Math.max(0, this.maxBytes - this.usedBytes));
  }

  get isEmpty(): boolean {
    return this.collected.length === 0;
  }

  private costOf(item: T): number {
    const serialized = toJson(item);
    // `+1` for the comma this item needs once it is not the first element.
    return utf8Bytes(serialized) + (this.collected.length > 0 ? 1 : 0);
  }
}
