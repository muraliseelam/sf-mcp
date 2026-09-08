/**
 * HTTP routing and the origin/host checks. DESIGN.md §6.
 *
 * Pure: every function here takes strings and returns a decision, so the rules
 * that decide whether a request is allowed to reach an authenticated Salesforce
 * session are unit tests rather than a running server.
 *
 * ### Why this server checks Origin and Host itself
 *
 * A local MCP server is not attacked over the network; it is attacked *through
 * the browser*. Any page the user visits can issue a cross-origin POST to
 * `http://127.0.0.1:3000/mcp`, and if the server answers, that page is talking
 * to the user's Salesforce org. A firewall does not help, because the request
 * comes from inside the machine.
 *
 * So a request must satisfy both:
 *
 *  - **Origin.** Absent (every native MCP client) or loopback. A page on
 *    `https://example.com` sends `Origin: https://example.com` and is refused.
 *  - **Host.** Loopback, matching what we bound.
 *
 * The MCP SDK has `allowedHosts`/`allowedOrigins` options for this, but it
 * marks them deprecated in favour of external middleware, and they cover only
 * the streamable transport — not the SSE fallback. Doing it here covers both
 * and keeps the rule in one tested place.
 *
 * `--allow-remote` relaxes it, because at that point the operator has said they
 * have put their own authenticating proxy in front. It relaxes nothing else.
 */

/** Path the streamable HTTP transport is served on. Also the DELETE endpoint. */
export const STREAMABLE_PATH = '/mcp';
/** Path an older client opens an SSE stream on. */
export const SSE_STREAM_PATH = '/sse';
/** Path an SSE client POSTs its messages back to. */
export const SSE_MESSAGE_PATH = '/messages';

export type Route =
  | { kind: 'streamable'; method: 'POST' | 'GET' | 'DELETE' }
  | { kind: 'sse-open' }
  | { kind: 'sse-message'; sessionId: string | null }
  | { kind: 'index' }
  | { kind: 'method-not-allowed'; allowed: readonly string[] }
  | { kind: 'not-found' };

/**
 * Maps a method and URL onto one of this server's endpoints.
 *
 * A wrong method on a real path is `method-not-allowed` rather than
 * `not-found`, because the two mean different things to whoever is debugging a
 * client config: one is "you have the wrong URL" and the other is "your client
 * is speaking the other transport".
 */
export function routeRequest(method: string | undefined, url: string | undefined): Route {
  const verb = (method ?? 'GET').toUpperCase();
  const path = pathOf(url);

  if (path === STREAMABLE_PATH) {
    if (verb === 'POST' || verb === 'GET' || verb === 'DELETE')
      return { kind: 'streamable', method: verb };
    return { kind: 'method-not-allowed', allowed: ['POST', 'GET', 'DELETE'] };
  }
  if (path === SSE_STREAM_PATH) {
    if (verb === 'GET') return { kind: 'sse-open' };
    return { kind: 'method-not-allowed', allowed: ['GET'] };
  }
  if (path === SSE_MESSAGE_PATH) {
    if (verb === 'POST') return { kind: 'sse-message', sessionId: sessionIdOf(url) };
    return { kind: 'method-not-allowed', allowed: ['POST'] };
  }
  if (path === '/' && verb === 'GET') return { kind: 'index' };

  return { kind: 'not-found' };
}

/** The path portion of a request URL, without the query string. */
export function pathOf(url: string | undefined): string {
  const raw = url ?? '/';
  const queryAt = raw.indexOf('?');
  const path = queryAt === -1 ? raw : raw.slice(0, queryAt);
  // A trailing slash is the same endpoint; `/mcp/` in a client config should
  // not be a mysterious 404.
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/** `sessionId` from the query string, or `null`. */
export function sessionIdOf(url: string | undefined): string | null {
  const raw = url ?? '';
  const queryAt = raw.indexOf('?');
  if (queryAt === -1) return null;
  const value = new URLSearchParams(raw.slice(queryAt + 1)).get('sessionId');
  return value === null || value.length === 0 ? null : value;
}

/** Hostnames that mean "this machine". */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1']);

/**
 * The hostname out of a `Host` header or an `Origin` URL, without the port.
 *
 * IPv6 literals are bracketed in both, and the brackets are part of the
 * hostname as written — so they are stripped here rather than at each caller.
 */
export function hostnameOf(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    return close === -1 ? trimmed : trimmed.slice(1, close);
  }
  const colon = trimmed.indexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

export interface GuardInput {
  /** The `Host` request header. */
  host: string | undefined;
  /** The `Origin` request header. Absent for every native MCP client. */
  origin: string | undefined;
  /** True when `--allow-remote` was passed. */
  allowRemote: boolean;
}

export type GuardVerdict = { allowed: true } | { allowed: false; reason: string };

/**
 * Decides whether a request may reach the MCP server.
 *
 * @see the module comment for why this exists at all.
 */
export function guardRequest(input: GuardInput): GuardVerdict {
  // The operator has taken responsibility for what reaches this port.
  if (input.allowRemote) return { allowed: true };

  if (input.host !== undefined && !isLoopbackHostname(hostnameOf(input.host))) {
    return {
      allowed: false,
      reason: `Refusing a request with Host "${input.host}": this server is bound to loopback and holds an authenticated Salesforce session. A non-loopback Host means the request was routed here under another name, which is how a DNS-rebinding attack reaches a local port. Start the server with --allow-remote only if you have deliberately put an authenticating proxy in front of it.`,
    };
  }

  // No Origin is the normal case: native MCP clients are not browsers and do
  // not send one. A *present* Origin means a web page is calling, and only a
  // page served from this machine has any business doing so.
  if (input.origin === undefined) return { allowed: true };

  const hostname = originHostname(input.origin);
  if (hostname !== null && isLoopbackHostname(hostname)) return { allowed: true };

  return {
    allowed: false,
    reason: `Refusing a request from Origin "${input.origin}": a page on another site must not be able to reach a local server that holds an authenticated Salesforce session. Only loopback origins, and clients that send no Origin at all, are accepted.`,
  };
}

/**
 * The hostname of an Origin header, or `null` if it is not a URL.
 *
 * `null` is refused by the caller: an Origin we cannot parse is one we cannot
 * vouch for, and "unparseable" must not be treated as "absent".
 */
export function originHostname(origin: string): string | null {
  const value = origin.trim();
  if (value.length === 0 || value === 'null') return null;
  try {
    return new URL(value).hostname;
  } catch (cause) {
    // Not a URL. Bound and deliberately not rethrown: the caller's answer is
    // "refuse", which is more useful than a 500.
    void cause;
    return null;
  }
}

/**
 * The body of `GET /` — what a human sees when they paste the URL in a browser.
 *
 * Deliberately says what this server is and what it is not, because a port that
 * answers with nothing is indistinguishable from a port that answers with
 * someone's org.
 */
export function indexBody(input: { version: string; host: string; port: number }): string {
  return [
    `sf-mcp ${input.version} — Salesforce MCP server`,
    '',
    'This is an MCP endpoint, not a web application.',
    '',
    `  Streamable HTTP  POST/GET/DELETE http://${input.host}:${input.port}${STREAMABLE_PATH}`,
    `  SSE (fallback)   GET  http://${input.host}:${input.port}${SSE_STREAM_PATH}`,
    `                   POST http://${input.host}:${input.port}${SSE_MESSAGE_PATH}?sessionId=<id>`,
    '',
    'It has no authentication of its own and holds an authenticated Salesforce',
    'session, so it binds loopback only unless --allow-remote is explicit. If you',
    'need it reachable from elsewhere, put your own authenticating proxy in front.',
    '',
  ].join('\n');
}
