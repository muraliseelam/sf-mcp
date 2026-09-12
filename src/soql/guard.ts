/**
 * SOQL safety. DESIGN.md §8.3.
 *
 * Four independent layers; each alone would be insufficient.
 *
 *  1. **Bind variables only.** Values arrive typed in `binds` and are serialized
 *     here. A caller's string never reaches the query text by concatenation.
 *  2. **Lexer-level whitelist** (this file). One statement, first token SELECT,
 *     balanced parens, no DML keyword in code position, no comments.
 *  3. **Hard row cap**, applied by the tool layer: 200 default, 2,000 ceiling.
 *  4. **Transport**: read tools issue `GET /query` only, which cannot perform DML.
 *
 * Layers 1–3 exist so we reject clearly and early rather than relying on the org
 * to say no.
 */

import { SfMcpError } from '../errors.js';
import { lex, SoqlLexError, type Token } from './lexer.js';

/** Row caps from §8.3 layer 3. The ceiling is not negotiable by the caller. */
export const DEFAULT_MAX_ROWS = 200;
export const HARD_MAX_ROWS = 2_000;

/**
 * Keywords that may never appear in code position.
 *
 * `FOR UPDATE` is rejected specifically because it takes row locks that persist
 * for the transaction and can block real users — it performs no DML, but an
 * agent should not be able to lock rows in someone's org.
 */
const FORBIDDEN_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'UPSERT', 'MERGE', 'UNDELETE']);

/** Second word of a forbidden `FOR <word>` pair. */
const FORBIDDEN_AFTER_FOR = new Set(['UPDATE', 'VIEW', 'REFERENCE']);

/** A value a caller may bind. Anything else is rejected before serialization. */
export type BindScalar = string | number | boolean | null;
export type BindValue = BindScalar | readonly BindScalar[];
export type Binds = Readonly<Record<string, BindValue>>;

export interface GuardSoqlInput {
  soql: string;
  binds?: Binds;
  maxRows?: number;
}

export interface GuardedQuery {
  /** The query with binds substituted, safe to send. */
  query: string;
  /** The effective row cap after clamping to {@link HARD_MAX_ROWS}. */
  maxRows: number;
  /** Bind names actually used, in first-appearance order. */
  usedBinds: readonly string[];
}

/**
 * Validates and materialises a query.
 *
 * @throws SfMcpError `SOQL_REJECTED` naming the offending token and its
 *         character position, so a model can fix the query rather than retry it.
 */
export function guardSoql(input: GuardSoqlInput): GuardedQuery {
  const tokens = tokenize(input.soql);

  assertNotEmpty(tokens, input.soql);
  assertNoComments(tokens);
  assertSingleStatement(tokens);
  assertStartsWithSelect(tokens);
  assertBalancedParens(tokens);
  assertNoForbiddenKeywords(tokens);

  const binds = input.binds ?? {};
  const usedBinds = collectBindNames(tokens);
  assertBindsMatch(tokens, usedBinds, binds);

  return {
    query: substituteBinds(input.soql, tokens, binds),
    maxRows: clampMaxRows(input.maxRows),
    usedBinds,
  };
}

/** Clamps to the hard ceiling rather than erroring: the caller still gets rows. */
export function clampMaxRows(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_MAX_ROWS;
  if (!Number.isInteger(requested) || requested < 1) {
    throw rejected(
      `maxRows must be a positive whole number; received ${String(requested)}.`,
      `Pass maxRows between 1 and ${HARD_MAX_ROWS}, or omit it for the default of ${DEFAULT_MAX_ROWS}.`,
    );
  }
  return Math.min(requested, HARD_MAX_ROWS);
}

// --- Individual checks -------------------------------------------------------

function tokenize(soql: string): Token[] {
  try {
    return lex(soql);
  } catch (cause) {
    if (cause instanceof SoqlLexError) {
      throw rejected(
        `${cause.message} (at character ${cause.position})`,
        'Close the quote or comment, or remove it — SOQL has no comment syntax.',
      );
    }
    throw cause;
  }
}

function assertNotEmpty(tokens: readonly Token[], soql: string): void {
  if (tokens.length === 0) {
    throw rejected(
      soql.trim().length === 0 ? 'The query is empty.' : 'The query contains no tokens.',
      'Pass a SOQL SELECT statement, for example `SELECT Id, Name FROM Account LIMIT 10`.',
    );
  }
}

/**
 * SOQL has no comment syntax, so a comment here is either a mistake or an
 * attempt to hide a keyword from this guard. Either way it is refused rather
 * than stripped — stripping would mean this parser and Salesforce's disagree
 * about which bytes are code.
 */
function assertNoComments(tokens: readonly Token[]): void {
  const comment = tokens.find((token) => token.kind === 'comment');
  if (comment !== undefined) {
    throw rejected(
      `The query contains a comment at character ${comment.start}. SOQL has no comment syntax, so this is refused rather than ignored.`,
      'Remove the comment from the query.',
    );
  }
}

function assertSingleStatement(tokens: readonly Token[]): void {
  const semicolon = tokens.find((token) => token.kind === 'punct' && token.value === ';');
  if (semicolon !== undefined) {
    throw rejected(
      `The query contains a ";" at character ${semicolon.start}. Exactly one statement is allowed, and SOQL statements are not semicolon-terminated.`,
      'Remove the ";" and send a single SELECT statement.',
    );
  }
}

function assertStartsWithSelect(tokens: readonly Token[]): void {
  const first = tokens[0]!;
  if (first.kind !== 'word' || first.value.toUpperCase() !== 'SELECT') {
    throw rejected(
      `The query must begin with SELECT; it begins with "${first.value}" at character ${first.start}.`,
      'Send a read-only SELECT statement. This tool cannot run anything else.',
    );
  }
}

function assertBalancedParens(tokens: readonly Token[]): void {
  let depth = 0;
  for (const token of tokens) {
    if (token.kind !== 'punct') continue;
    if (token.value === '(') depth += 1;
    if (token.value === ')') {
      depth -= 1;
      if (depth < 0) {
        throw rejected(
          `Unbalanced parentheses: a ")" at character ${token.start} closes a group that was never opened.`,
          'Balance the parentheses in the query.',
        );
      }
    }
  }
  if (depth !== 0) {
    throw rejected(
      `Unbalanced parentheses: ${depth} unclosed "(" in the query.`,
      'Balance the parentheses in the query.',
    );
  }
}

/**
 * Rejects DML keywords in code position. String literals are already separate
 * tokens by this point, so `WHERE Name = 'Update the contract'` passes while
 * `SELECT Id FROM Account FOR UPDATE` does not.
 */
function assertNoForbiddenKeywords(tokens: readonly Token[]): void {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word') continue;
    const upper = token.value.toUpperCase();

    if (upper === 'FOR') {
      const next = tokens[index + 1];
      if (next?.kind === 'word' && FORBIDDEN_AFTER_FOR.has(next.value.toUpperCase())) {
        throw rejected(
          `"FOR ${next.value.toUpperCase()}" is not allowed (at character ${token.start}). FOR UPDATE takes row locks that persist for the transaction and can block real users; FOR VIEW and FOR REFERENCE write tracking data.`,
          'Remove the FOR clause. A plain SELECT returns the same rows.',
        );
      }
    }

    if (FORBIDDEN_WORDS.has(upper)) {
      throw rejected(
        `"${token.value}" is not allowed in a query (at character ${token.start}). This tool is read-only.`,
        'Remove the statement. To change data, use a tool that states it writes — none is registered in this build.',
      );
    }
  }
}

function collectBindNames(tokens: readonly Token[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const token of tokens) {
    if (token.kind !== 'bind' || seen.has(token.value)) continue;
    seen.add(token.value);
    ordered.push(token.value);
  }
  return ordered;
}

/**
 * Placeholders and binds must correspond exactly, in both directions. A missing
 * bind is never substituted partially — a half-substituted query is how a `:id`
 * ends up reaching the org as a literal column reference.
 */
function assertBindsMatch(
  tokens: readonly Token[],
  usedBinds: readonly string[],
  binds: Binds,
): void {
  const provided = Object.keys(binds);

  const missing = usedBinds.filter((name) => !Object.hasOwn(binds, name));
  if (missing.length > 0) {
    const first = tokens.find((token) => token.kind === 'bind' && token.value === missing[0]);
    throw rejected(
      `The query uses ${missing.map((name) => `:${name}`).join(', ')} but no such bind was provided (first at character ${first?.start ?? 0}).`,
      `Pass every placeholder in \`binds\`, for example { "${missing[0]}": "value" }.`,
    );
  }

  const unused = provided.filter((name) => !usedBinds.includes(name));
  if (unused.length > 0) {
    throw rejected(
      `These binds were provided but never used: ${unused.map((name) => `:${name}`).join(', ')}. An unused bind usually means the placeholder is misspelled in the query.`,
      'Remove the unused bind, or fix the placeholder name in the query so they match.',
    );
  }
}

/**
 * Replaces placeholders right-to-left so that earlier offsets stay valid while
 * the string is being rewritten.
 */
function substituteBinds(soql: string, tokens: readonly Token[], binds: Binds): string {
  const bindTokens = tokens.filter((token) => token.kind === 'bind');
  let result = soql;

  for (let index = bindTokens.length - 1; index >= 0; index -= 1) {
    const token = bindTokens[index]!;
    const literal = formatBindValue(token.value, binds[token.value]);
    result = result.slice(0, token.start) + literal + result.slice(token.end);
  }
  return result;
}

/**
 * Serializes one bind to a SOQL literal.
 *
 * This is the only place a caller-supplied value becomes query text, which is
 * why every branch is explicit and the default is a rejection rather than a
 * `String(value)`.
 */
/**
 * A SOQL date or datetime literal: `2026-01-01` or `2026-01-01T00:00:00Z` (with
 * optional fraction and a `Z` or `±hh:mm` offset). The org refuses these in
 * quotes — "value of filter criterion for field 'CreatedDate' must be of type
 * dateTime and should not be enclosed in quotes", verbatim from a real org — so
 * a bind that is exactly one of these is written bare. The pattern admits only
 * digits and the literal's own punctuation, so nothing written bare can carry
 * SOQL syntax.
 */
const SOQL_DATE_LITERAL = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/;

export function formatBindValue(name: string, value: BindValue | undefined): string {
  if (value === null) return 'NULL';

  switch (typeof value) {
    case 'boolean':
      return value ? 'TRUE' : 'FALSE';

    case 'number':
      if (!Number.isFinite(value)) {
        throw rejected(
          `Bind :${name} is ${String(value)}, which has no SOQL representation.`,
          `Pass a finite number for :${name}.`,
        );
      }
      return String(value);

    case 'string':
      if (SOQL_DATE_LITERAL.test(value)) return value;
      return `'${escapeSoqlString(value)}'`;

    case 'object': {
      if (!Array.isArray(value)) break;
      // An IN () list is a syntax error at the org; say so here instead.
      if (value.length === 0) {
        throw rejected(
          `Bind :${name} is an empty list, which cannot be used in an IN clause.`,
          `Give :${name} at least one value, or remove the condition.`,
        );
      }
      const items = value.map((item, position) =>
        formatBindValue(`${name}[${position}]`, item as BindValue),
      );
      return `(${items.join(', ')})`;
    }

    default:
      break;
  }

  throw rejected(
    `Bind :${name} has type ${value === undefined ? 'undefined' : typeof value}, which cannot be serialized into a query.`,
    `Pass a string, number, boolean, null, or an array of those for :${name}.`,
  );
}

/**
 * Escapes a string for a SOQL literal.
 *
 * Backslash first, or the backslashes added by the later replacements would
 * themselves be escaped and the output would be wrong.
 */
export function escapeSoqlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function rejected(message: string, remediation: string): SfMcpError {
  return new SfMcpError('SOQL_REJECTED', message, remediation);
}
