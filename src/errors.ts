/**
 * One error type, thrown, never swallowed. DESIGN.md §4.1.
 *
 * Every error reaches a model as text containing `code`, `message` and
 * `remediation`. That makes remediation part of the API surface: it is written
 * for a model to *act* on — a literal command or edit — not for a human to read
 * and sigh at. A remediation of "check your configuration" is a bug.
 */

export const SF_MCP_ERROR_CODES = [
  'NO_ORGS_AUTHENTICATED',
  'ORG_NOT_FOUND',
  'WRITE_NOT_ALLOWED',
  'PRODUCTION_WRITE_NOT_ALLOWED',
  'CONFIRMATION_REQUIRED',
  'CONFIRMATION_EXPIRED',
  'CONFIRMATION_MISMATCH',
  'SOQL_REJECTED',
  'CURSOR_INVALID',
  'CURSOR_ORG_MISMATCH',
  'API_LIMIT_EXHAUSTED',
  'METADATA_UNPARSEABLE',
  'UPSTREAM_ERROR',
] as const;

export type SfMcpErrorCode = (typeof SF_MCP_ERROR_CODES)[number];

export class SfMcpError extends Error {
  constructor(
    readonly code: SfMcpErrorCode,
    /** Actionable, and names the offending thing. */
    message: string,
    /** The literal command or edit to make. */
    readonly remediation: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SfMcpError';
  }

  /**
   * The exact text an MCP client shows the model. Kept here rather than at each
   * throw site so every error reads the same way.
   */
  toModelText(): string {
    return `${this.code}: ${this.message}\nRemediation: ${this.remediation}`;
  }
}

export function isSfMcpError(value: unknown): value is SfMcpError {
  return value instanceof SfMcpError;
}

/**
 * Wraps anything thrown by an upstream library. Used at the `OrgProvider` and
 * jsforce boundaries so a stack trace never reaches a model.
 */
export function upstreamError(operation: string, cause: unknown, remediation: string): SfMcpError {
  return new SfMcpError(
    'UPSTREAM_ERROR',
    `${operation} failed: ${describeCause(cause)}`,
    remediation,
    cause,
  );
}

/**
 * Salesforce libraries reject with an `Error` most of the time, but not always.
 * A plain object coerces to "[object Object]", which tells a model nothing, so
 * anything that is not an Error is described rather than coerced.
 */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  if (typeof cause === 'number' || typeof cause === 'boolean') return String(cause);
  if (cause === null || cause === undefined) return String(cause);
  if (typeof cause === 'object') {
    try {
      return JSON.stringify(cause);
    } catch (nested) {
      // Circular or otherwise unserialisable. The upstream failure is what
      // matters; do not replace it with a serialisation error.
      void nested;
      return 'an object that could not be serialised';
    }
  }
  return `a value of type ${typeof cause}`;
}
