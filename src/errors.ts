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
  /**
   * The request was refused because truncating it would produce a *misleading*
   * answer rather than an incomplete one — DESIGN.md §11 row 20. A truncated
   * row list reads as "here are 120 of 50,000" and is fine; a truncated diff
   * reads as "these are the differences" and is a correctness failure.
   *
   * Not in the §4.1 enum as written: the failure table demands this behaviour
   * but the catalogue had no code for it. See the milestone 4 notes.
   */
  'RESULT_TOO_LARGE',
  /**
   * A `sourcePath`-style argument resolved outside `--project-dir` (Q5). Kept
   * distinct from `UPSTREAM_ERROR` because the fix is a different path, not a
   * retry.
   */
  'PATH_OUTSIDE_PROJECT',
  /**
   * An argument was well-typed but not valid — a deploy id that is not a
   * deploy id, a `modifiedSince` that is not ISO-8601, two mutually exclusive
   * arguments both supplied.
   *
   * Not in the §4.1 enum: the design assumed the schema catches bad input, but
   * a schema can only check shape. These checks exist so the caller gets a
   * fixable message here instead of an opaque one from the org — which is the
   * whole point of §11's "name both the failure and the fix".
   */
  'INVALID_ARGUMENT',
  /**
   * The org was reached and does not have the named thing — a deploy id, a
   * Flow, an SObject.
   *
   * Distinct from `ORG_NOT_FOUND`, which is about the org itself: the
   * remediation for one is "check targetOrg", for the other "check the name".
   * §4.1 had only the former.
   */
  'NOT_FOUND',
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
 * What an org error becomes before it reaches a model.
 *
 * Found in the first real-org run: every org refusal was rendered as
 * `UPSTREAM_ERROR` with "check the org is reachable, then retry" — for a
 * misspelled object, a field that does not exist, a malformed id. Each of those
 * is fixed by changing the argument, not by retrying, and a remediation that
 * says "retry" sends a model in circles. So the org's own error code, which
 * jsforce puts on `errorCode` (and `name`), decides the code and the
 * remediation here.
 *
 * The sets are deliberately short and only hold codes whose meaning is
 * unambiguous. `INVALID_CROSS_REFERENCE_KEY`, for instance, can mean a wrong id
 * *or* a record the user cannot see, so it stays generic.
 */
export interface OrgErrorClassification {
  code: SfMcpErrorCode;
  message: string;
  remediation: string;
}

/** The thing named does not exist in this org. */
const ORG_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'INVALID_TYPE',
  'ENTITY_IS_DELETED',
  'INVALID_INPUT',
]);

/** The request was well-formed for us and malformed for the org. */
const ORG_INVALID_ARGUMENT_CODES: ReadonlySet<string> = new Set([
  'INVALID_FIELD',
  'MALFORMED_QUERY',
  'INVALID_QUERY_FILTER_OPERATOR',
  'MALFORMED_ID',
  'INVALID_FIELD_FOR_INSERT_UPDATE',
  'INVALID_TYPE_ON_FIELD_IN_RECORD',
  'STRING_TOO_LONG',
  'JSON_PARSER_ERROR',
  'REQUIRED_FIELD_MISSING',
  'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST',
]);

/** The authenticated user is not allowed to do this. */
const ORG_ACCESS_CODES: ReadonlySet<string> = new Set([
  'INSUFFICIENT_ACCESS',
  'INSUFFICIENT_ACCESS_OR_READONLY',
  'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
  'API_DISABLED_FOR_ORG',
]);

/** The session is no longer usable. */
const ORG_SESSION_CODES: ReadonlySet<string> = new Set([
  'INVALID_SESSION_ID',
  'INVALID_LOGIN',
  'INVALID_OPERATION_WITH_EXPIRED_PASSWORD',
]);

/**
 * Message texts the org uses for the cases above when no code reaches us — the
 * SOAP and Metadata paths surface only the text. Each pattern is the org's own
 * wording, verbatim from a real response.
 */
const ORG_MESSAGE_PATTERNS: readonly { pattern: RegExp; code: string }[] = [
  { pattern: /The requested resource does not exist/i, code: 'NOT_FOUND' },
  { pattern: /sObject type '[^']*' is not supported/i, code: 'INVALID_TYPE' },
  { pattern: /Invalid ID or name:/i, code: 'INVALID_INPUT' },
  { pattern: /No such column '/i, code: 'INVALID_FIELD' },
  { pattern: /malformed id/i, code: 'MALFORMED_ID' },
  // Not the org at all: source-deploy-retrieve could not find a local path.
  // Rendering this as "check the org is reachable" sent the first real-org run
  // to the wrong place entirely.
  { pattern: /File or folder not found/i, code: 'LOCAL_PATH_NOT_FOUND' },
];

/**
 * The code as the org spells it. jsforce carries SOAP fault codes with their
 * namespace prefix (`sf:MALFORMED_ID`); the REST path has none.
 */
function bareCode(code: string): string {
  return code.replace(/^[A-Za-z]+:/, '');
}

/** The org's own error code, or `undefined` when the failure did not carry one. */
export function orgErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined;
  const record = cause as { errorCode?: unknown; name?: unknown; message?: unknown };
  if (typeof record.errorCode === 'string' && record.errorCode.length > 0) {
    return bareCode(record.errorCode);
  }
  // jsforce sets `name` to the code as well; a generic `Error` says "Error".
  if (typeof record.name === 'string' && /^[A-Z][A-Z0-9_]{3,}$/.test(record.name)) {
    return record.name;
  }
  if (typeof record.message === 'string') {
    // The Metadata API path surfaces the code only as a "CODE: text" prefix.
    const prefixed = /^([A-Z][A-Z0-9_]{3,}): /.exec(record.message);
    if (prefixed?.[1] !== undefined) return prefixed[1];
    for (const { pattern, code } of ORG_MESSAGE_PATTERNS) {
      if (pattern.test(record.message)) return code;
    }
  }
  return undefined;
}

export function classifyOrgError(cause: unknown): OrgErrorClassification {
  const code = orgErrorCode(cause);
  // A library can reject with an Error whose message is empty. Rendering that
  // as "failed the request: " and nothing else tells a model less than the
  // error's own name would. Seen once in the first real-org run, on a Dev Hub
  // whose session was being refreshed.
  const described = describeCause(cause);
  const detail =
    described.trim().length > 0
      ? described
      : `the library gave no message (${code ?? (cause instanceof Error ? cause.name : typeof cause)})`;

  if (code === 'LOCAL_PATH_NOT_FOUND') {
    return {
      code: 'INVALID_ARGUMENT',
      message: `A local path does not exist on the machine running this server: ${detail}`,
      remediation:
        'sourcePath is resolved on the machine running this server, inside --project-dir. Pass a path that exists there, or restart the server with --project-dir pointing at your checkout.',
    };
  }
  if (code !== undefined && ORG_NOT_FOUND_CODES.has(code)) {
    return {
      code: 'NOT_FOUND',
      message: `The org has no such thing (${code}): ${detail}`,
      remediation:
        'Names are API names and are case-sensitive. describe_object lists an object and its fields, list_metadata lists components by type, list_apex_classes lists classes, and soql_query finds record ids.',
    };
  }
  if (code !== undefined && ORG_INVALID_ARGUMENT_CODES.has(code)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: `The org rejected the request as malformed (${code}): ${detail}`,
      remediation:
        code === 'INVALID_FIELD'
          ? // The org says "No such column" for a field that exists but that
            // this user has no field-level security on — seen with a freshly
            // deployed custom field. A model told only "fix the name" would
            // loop on a name that is right.
            'Check the field API name with describe_object. If the field exists, the authenticated user may lack field-level security on it: grant it through a profile or permission set. Record ids are 15 or 18 characters.'
          : 'Fix the argument the org named and call again. describe_object gives the API name and type of every field; record ids are 15 or 18 characters.',
    };
  }
  if (code !== undefined && ORG_ACCESS_CODES.has(code)) {
    return {
      code: 'UPSTREAM_ERROR',
      message: `The org refused this for the authenticated user (${code}): ${detail}`,
      remediation:
        'This user lacks permission for the operation. Grant it through a profile or permission set, or authenticate a user who has it with `sf org login web --alias <alias>` and pass that alias as targetOrg.',
    };
  }
  if (code !== undefined && ORG_SESSION_CODES.has(code)) {
    return {
      code: 'UPSTREAM_ERROR',
      message: `The org session is no longer usable (${code}): ${detail}`,
      remediation:
        'Re-authenticate with `sf org login web --alias <alias>` and call again. This server holds no credentials of its own and cannot refresh a login the CLI cannot.',
    };
  }
  return {
    code: 'UPSTREAM_ERROR',
    message: `The org rejected or failed the request: ${detail}`,
    remediation:
      'Check the org is reachable with `sf org display`, then retry. If the session expired, run `sf org login web --alias <alias>`.',
  };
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
