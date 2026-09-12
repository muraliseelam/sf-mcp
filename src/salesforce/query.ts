/**
 * Budget-bounded SOQL paging. DESIGN.md §7.2, §7.3.
 *
 * The hard part is not the budget, it is that the budget boundary and the org's
 * batch boundary are unrelated. A REST query returns up to 2,000 rows per batch
 * and hands back a `nextRecordsUrl` for the batch *after* it. If the token
 * budget stops us 120 rows into a 2,000-row batch, resuming from that
 * `nextRecordsUrl` skips 1,880 rows — silently, and with a `totalSize` that
 * still says 50,000, so nothing in the response looks wrong.
 *
 * So a cursor records the locator that *produced* the batch we stopped inside,
 * plus how far into it we got, and resuming re-fetches that batch and skips
 * forward. One extra API call on resume, and every row is returned exactly once.
 *
 * **Why not `OFFSET`:** SOQL `OFFSET` is capped at 2,000 rows, so an
 * offset-based pager structurally cannot walk a 50,000-row result.
 */

import type { BudgetedWriter } from '../context/budget.js';
import type { SoqlCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import type { OrgConnection, QueryResult } from './orgProvider.js';

export type QueryApi = 'data' | 'tooling';

export interface PagedQueryInput<T> {
  connection: OrgConnection;
  /** The guarded, bind-substituted query. */
  soql: string;
  api: QueryApi;
  /** Effective row cap for this page, already clamped by the guard. */
  maxRows: number;
  writer: BudgetedWriter<T>;
  /** Reduces one raw record to what the tool returns. */
  project: (record: unknown) => T;
  /**
   * Optional post-projection filter, applied **inside** the pager.
   *
   * Filtering after paging would let excluded rows consume the page's budget,
   * producing a short page whose withheld count describes the unfiltered
   * stream — so any filter the org could not apply has to run here.
   */
  include?: (row: T) => boolean;
  /** Resume position, or `null` to start from the beginning. */
  resume: SoqlCursorState | null;
}

export interface PagedQueryResult<T> {
  rows: readonly T[];
  /** API calls this page consumed, counted rather than estimated. */
  apiCalls: number;
  /** Position for the next page, or `null` when the result is exhausted. */
  nextState: SoqlCursorState | null;
  totalSize: number;
  /**
   * Source records consumed across every page so far, including this one.
   *
   * This is the position in the result stream, **not** the number of rows
   * returned — they differ whenever `include` rejects a row. It is the one that
   * `totalSize` can be subtracted from, because `totalSize` also counts the
   * stream rather than the output.
   */
  scannedSoFar: number;
  /** Why we stopped, or `null` when we stopped because there was nothing left. */
  reason: 'row-cap' | 'token-budget' | null;
}

/**
 * Walks a query, filling one page.
 *
 * @throws SfMcpError `RESULT_TOO_LARGE` when a single row cannot fit an empty
 *         page. Returning an empty page plus a cursor at the same position
 *         would loop the caller forever, so we name the row and say what to
 *         narrow instead.
 */
export async function runPagedQuery<T>(input: PagedQueryInput<T>): Promise<PagedQueryResult<T>> {
  let apiCalls = 0;

  const fetchFirst = async (): Promise<QueryResult<unknown>> => {
    apiCalls += 1;
    return input.api === 'tooling'
      ? input.connection.toolingQuery<unknown>(input.soql)
      : input.connection.query<unknown>(input.soql);
  };
  const fetchMore = async (url: string): Promise<QueryResult<unknown>> => {
    apiCalls += 1;
    return input.connection.queryMore<unknown>(url);
  };

  // `locator` is the URL that produced the batch currently being walked. `null`
  // means "the original query produced it", which is true for the first batch
  // and is exactly what makes a first-page cursor resumable.
  let locator: string | null = input.resume?.nextRecordsUrl ?? null;
  let batch = locator === null ? await fetchFirst() : await fetchMore(locator);
  let index = input.resume?.skipInBatch ?? 0;

  const returnedBefore = input.resume?.returnedSoFar ?? 0;
  const totalSize = normalizeTotal(batch, returnedBefore);
  const rows: T[] = [];
  /** Records consumed in *this* page, filtered or not. */
  let scanned = 0;

  for (;;) {
    const records = Array.isArray(batch.records) ? batch.records : [];

    while (index < records.length) {
      if (rows.length >= input.maxRows) {
        return stopped('row-cap');
      }
      const row = input.project(records[index]);

      if (input.include !== undefined && !input.include(row)) {
        index += 1;
        scanned += 1;
        continue;
      }

      if (!input.writer.tryPush(row)) {
        if (rows.length === 0 && !input.writer.fitsAlone(row)) {
          throw rowTooLarge(returnedBefore + scanned);
        }
        return stopped('token-budget');
      }
      rows.push(row);
      index += 1;
      scanned += 1;
    }

    if (batch.done === true || typeof batch.nextRecordsUrl !== 'string') {
      return {
        rows,
        apiCalls,
        nextState: null,
        totalSize,
        scannedSoFar: returnedBefore + scanned,
        reason: null,
      };
    }

    locator = batch.nextRecordsUrl;
    batch = await fetchMore(locator);
    index = 0;
  }

  function stopped(reason: 'row-cap' | 'token-budget'): PagedQueryResult<T> {
    return {
      rows,
      apiCalls,
      nextState: {
        nextRecordsUrl: locator,
        skipInBatch: index,
        returnedSoFar: returnedBefore + scanned,
        totalSize,
      },
      totalSize,
      scannedSoFar: returnedBefore + scanned,
      reason,
    };
  }
}

/**
 * `totalSize` as the org reports it, floored at what we have already returned.
 *
 * A `totalSize` smaller than the rows already handed out would make `withheld`
 * negative, and a negative withheld count reads to a model as "I have all of
 * it". Aggregate queries and unusual Tooling objects both produce totals that do
 * not match the row stream, so this is a real case rather than a hypothetical.
 */
function normalizeTotal(batch: QueryResult<unknown>, returnedBefore: number): number {
  const reported =
    typeof batch.totalSize === 'number' && Number.isFinite(batch.totalSize)
      ? batch.totalSize
      : returnedBefore + (Array.isArray(batch.records) ? batch.records.length : 0);
  return Math.max(reported, returnedBefore);
}

function rowTooLarge(rowNumber: number): SfMcpError {
  return new SfMcpError(
    'RESULT_TOO_LARGE',
    `Row ${rowNumber + 1} of this result does not fit in the response budget on its own, so no page can contain it. This is almost always a long text or rich text field being selected.`,
    'Remove long text fields from the SELECT list, or raise --max-response-tokens. To read one large field, query that single record with only that field selected.',
  );
}

/**
 * Strips the `attributes` envelope the REST API wraps every record in.
 *
 * It is `{type, url}` on every single row, so on a 200-row page it is pure
 * overhead — and the `type` is already known from the query.
 */
export function stripAttributes(record: unknown): Record<string, unknown> {
  if (typeof record !== 'object' || record === null) return {};
  return stripDeep(record as Record<string, unknown>);
}

/**
 * `attributes` appears on every record the REST API returns, including the
 * parent object of a relationship field (`Owner.attributes`) and each row of a
 * subquery (`Contacts.records[n].attributes`). Seen against a real org: a
 * three-row query with `Owner.Name` carried three `{type, url}` objects the
 * model has no use for. Removed at every depth; the shape is otherwise kept.
 */
function stripDeep(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'attributes') continue;
    out[key] = stripValue(value);
  }
  return out;
}

function stripValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripValue);
  if (typeof value === 'object' && value !== null) {
    return stripDeep(value as Record<string, unknown>);
  }
  return value;
}
