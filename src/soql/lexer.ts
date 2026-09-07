/**
 * A hand-written SOQL lexer. DESIGN.md §8.3 layer 2, §12.
 *
 * Hand-written rather than a dependency on purpose: the job here is to
 * **reject** dangerous input, not to *understand* SOQL. A short lexer plus a
 * whitelist validator is auditable in one sitting and has no upgrade risk, which
 * matters more for code whose entire purpose is refusing hostile input than
 * saving the lines would.
 *
 * The lexer exists because rejecting on the raw string false-positives:
 * `WHERE Name = 'Update the contract'` contains "UPDATE" but is perfectly safe.
 * Only tokenization tells that apart from a keyword in code position.
 *
 * **Comments are tokenized, not stripped.** SOQL itself has no comment syntax,
 * so a comment-like sequence is never legitimate here, and stripping one would
 * mean this lexer and Salesforce's parser disagree about which bytes are code —
 * which is exactly the gap an injection needs. The guard refuses them (§8.3).
 */

export const TOKEN_KINDS = ['word', 'string', 'number', 'bind', 'punct', 'comment'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export interface Token {
  kind: TokenKind;
  /**
   * For `string`, the decoded literal value. For `bind`, the name without its
   * leading colon. For `comment`, the raw text including its delimiters.
   * Otherwise the source text of the token.
   */
  value: string;
  /** Offset of the token's first character in the source. */
  start: number;
  /** Offset one past the token's last character. */
  end: number;
}

/** A lexing failure. Carries a position so the caller can name it. */
export class SoqlLexError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = 'SoqlLexError';
  }
}

const WHITESPACE = new Set([' ', '\t', '\r', '\n', '\f', '\v']);

/**
 * Tokenizes a SOQL string.
 *
 * @throws SoqlLexError on an unterminated string literal or block comment —
 *         constructs where the rest of the input cannot be classified at all.
 */
export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const char = source[index]!;

    if (WHITESPACE.has(char)) {
      index += 1;
      continue;
    }

    if (
      (char === '/' && source[index + 1] === '/') ||
      (char === '-' && source[index + 1] === '-')
    ) {
      const token = readLineComment(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    if (char === '/' && source[index + 1] === '*') {
      const token = readBlockComment(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    if (char === "'") {
      const token = readString(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    if (isDigit(char)) {
      const token = readNumber(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    // A bind is `:` immediately followed by an identifier start. `:` followed by
    // a digit is punctuation, which is what keeps `2026-09-07T00:00:00Z` and
    // `LAST_N_DAYS:30` from lexing as binds.
    if (char === ':' && isIdentifierStart(source[index + 1])) {
      const token = readBind(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    if (isIdentifierStart(char)) {
      const token = readWord(source, index);
      tokens.push(token);
      index = token.end;
      continue;
    }

    tokens.push({ kind: 'punct', value: char, start: index, end: index + 1 });
    index += 1;
  }

  return tokens;
}

function readLineComment(source: string, start: number): Token {
  let index = start;
  while (index < source.length && source[index] !== '\n') index += 1;
  return { kind: 'comment', value: source.slice(start, index), start, end: index };
}

function readBlockComment(source: string, start: number): Token {
  let index = start + 2;
  while (index < source.length) {
    if (source[index] === '*' && source[index + 1] === '/') {
      return { kind: 'comment', value: source.slice(start, index + 2), start, end: index + 2 };
    }
    index += 1;
  }
  throw new SoqlLexError(
    'Unterminated block comment: the query opens a block comment and never closes it.',
    start,
  );
}

/**
 * Reads a single-quoted literal.
 *
 * SOQL escapes a quote as `\'` and a backslash as `\\`. Both are handled,
 * because getting this wrong is precisely how a "closing" quote that is actually
 * escaped lets the remainder of an injected statement lex as code.
 */
function readString(source: string, start: number): Token {
  let index = start + 1;
  let value = '';

  while (index < source.length) {
    const char = source[index]!;

    if (char === '\\') {
      const next = source[index + 1];
      if (next === undefined) {
        throw new SoqlLexError('Unterminated string literal: it ends with a backslash.', start);
      }
      value += next;
      index += 2;
      continue;
    }
    if (char === "'") {
      return { kind: 'string', value, start, end: index + 1 };
    }
    value += char;
    index += 1;
  }

  throw new SoqlLexError('Unterminated string literal: no closing quote.', start);
}

function readNumber(source: string, start: number): Token {
  let index = start;
  while (index < source.length && (isDigit(source[index]!) || source[index] === '.')) index += 1;
  return { kind: 'number', value: source.slice(start, index), start, end: index };
}

function readBind(source: string, start: number): Token {
  let index = start + 1;
  while (index < source.length && isIdentifierPart(source[index]!)) index += 1;
  return { kind: 'bind', value: source.slice(start + 1, index), start, end: index };
}

function readWord(source: string, start: number): Token {
  let index = start;
  while (index < source.length && isIdentifierPart(source[index]!)) index += 1;
  return { kind: 'word', value: source.slice(start, index), start, end: index };
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

/**
 * Identifier characters are ASCII only, deliberately. A Unicode-aware test would
 * let a homoglyph — a Cyrillic `е` inside `dеlete` — lex as one identifier that
 * the keyword check then misses while Salesforce reads it as something else.
 * Restricting to ASCII makes any such character fall out as punctuation, where
 * it cannot masquerade as part of a keyword.
 */
function isIdentifierStart(char: string | undefined): boolean {
  if (char === undefined) return false;
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_';
}

function isIdentifierPart(char: string): boolean {
  return isIdentifierStart(char) || isDigit(char);
}
