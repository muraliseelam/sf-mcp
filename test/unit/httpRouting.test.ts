/**
 * HTTP routing and the origin/host guard. DESIGN.md §6.
 *
 * The guard is the security-relevant part and it is pure, so it is tested here
 * against strings rather than through a socket. The threat it exists for is not
 * a remote attacker: it is any web page the user visits issuing a cross-origin
 * POST to `http://127.0.0.1:3000/mcp`. A firewall cannot help with that, because
 * the request comes from inside the machine.
 */

import { describe, expect, it } from 'vitest';

import {
  SSE_MESSAGE_PATH,
  SSE_STREAM_PATH,
  STREAMABLE_PATH,
  guardRequest,
  hostnameOf,
  indexBody,
  isLoopbackHostname,
  originHostname,
  pathOf,
  routeRequest,
  sessionIdOf,
} from '../../src/transports/httpRouting.js';

describe('routeRequest', () => {
  it('routes the three streamable methods to the streamable endpoint', () => {
    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      expect(routeRequest(method, STREAMABLE_PATH)).toEqual({ kind: 'streamable', method });
    }
  });

  it('accepts a lowercase method', () => {
    expect(routeRequest('post', '/mcp')).toEqual({ kind: 'streamable', method: 'POST' });
  });

  it('routes the SSE stream and its message endpoint', () => {
    expect(routeRequest('GET', SSE_STREAM_PATH)).toEqual({ kind: 'sse-open' });
    expect(routeRequest('POST', `${SSE_MESSAGE_PATH}?sessionId=abc`)).toEqual({
      kind: 'sse-message',
      sessionId: 'abc',
    });
  });

  it('reports a missing sessionId rather than inventing one', () => {
    expect(routeRequest('POST', SSE_MESSAGE_PATH)).toEqual({
      kind: 'sse-message',
      sessionId: null,
    });
    expect(routeRequest('POST', '/messages?sessionId=')).toEqual({
      kind: 'sse-message',
      sessionId: null,
    });
  });

  it('distinguishes a wrong method from a wrong path', () => {
    // "You have the wrong URL" and "your client is speaking the other
    // transport" are different problems with different fixes.
    expect(routeRequest('PUT', '/mcp')).toEqual({
      kind: 'method-not-allowed',
      allowed: ['POST', 'GET', 'DELETE'],
    });
    expect(routeRequest('POST', '/sse')).toEqual({ kind: 'method-not-allowed', allowed: ['GET'] });
    expect(routeRequest('GET', '/messages')).toEqual({
      kind: 'method-not-allowed',
      allowed: ['POST'],
    });
    expect(routeRequest('GET', '/nope')).toEqual({ kind: 'not-found' });
  });

  it('serves an index at the root, so a pasted URL explains itself', () => {
    expect(routeRequest('GET', '/')).toEqual({ kind: 'index' });
    expect(routeRequest('POST', '/')).toEqual({ kind: 'not-found' });
  });

  it('treats a trailing slash as the same endpoint', () => {
    // `/mcp/` in a client config should not be a mysterious 404.
    expect(routeRequest('POST', '/mcp/')).toEqual({ kind: 'streamable', method: 'POST' });
  });

  it('ignores the query string when matching the path', () => {
    expect(routeRequest('POST', '/mcp?foo=bar')).toEqual({ kind: 'streamable', method: 'POST' });
  });
});

describe('pathOf and sessionIdOf', () => {
  it('strips the query string', () => {
    expect(pathOf('/messages?sessionId=abc')).toBe('/messages');
    expect(pathOf(undefined)).toBe('/');
  });

  it('keeps the root path as a single slash', () => {
    expect(pathOf('/')).toBe('/');
  });

  it('reads only the sessionId parameter', () => {
    expect(sessionIdOf('/messages?other=1&sessionId=abc&more=2')).toBe('abc');
    expect(sessionIdOf('/messages?other=1')).toBeNull();
    expect(sessionIdOf(undefined)).toBeNull();
  });
});

describe('hostnameOf and isLoopbackHostname', () => {
  it('strips the port', () => {
    expect(hostnameOf('127.0.0.1:3000')).toBe('127.0.0.1');
    expect(hostnameOf('localhost')).toBe('localhost');
  });

  it('unwraps a bracketed IPv6 literal', () => {
    expect(hostnameOf('[::1]:3000')).toBe('::1');
    expect(hostnameOf('[::1]')).toBe('::1');
  });

  it('leaves an unterminated bracket alone rather than guessing', () => {
    expect(hostnameOf('[::1')).toBe('[::1');
  });

  it('recognises every spelling of this machine', () => {
    for (const name of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '0:0:0:0:0:0:0:1']) {
      expect(isLoopbackHostname(name)).toBe(true);
    }
    expect(isLoopbackHostname('example.com')).toBe(false);
    expect(isLoopbackHostname('10.0.0.5')).toBe(false);
  });
});

describe('originHostname', () => {
  it('returns the hostname of a real origin', () => {
    expect(originHostname('http://localhost:3000')).toBe('localhost');
    expect(originHostname('https://evil.example')).toBe('evil.example');
  });

  it('returns null for anything that is not a URL, so it can be refused', () => {
    // "Unparseable" must not be treated as "absent".
    expect(originHostname('not a url')).toBeNull();
    expect(originHostname('null')).toBeNull();
    expect(originHostname('')).toBeNull();
  });
});

describe('guardRequest', () => {
  const local = { host: '127.0.0.1:3000', allowRemote: false };

  it('accepts a native client, which sends no Origin at all', () => {
    expect(guardRequest({ ...local, origin: undefined })).toEqual({ allowed: true });
  });

  it('accepts a loopback Origin', () => {
    expect(guardRequest({ ...local, origin: 'http://localhost:3000' })).toEqual({ allowed: true });
    expect(guardRequest({ ...local, origin: 'http://127.0.0.1:5173' })).toEqual({ allowed: true });
  });

  it('refuses a page on another site, which is the attack this exists for', () => {
    const verdict = guardRequest({ ...local, origin: 'https://evil.example' });

    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed === false && verdict.reason).toContain('evil.example');
    expect(verdict.allowed === false && verdict.reason).toContain('authenticated Salesforce');
  });

  it('refuses an Origin it cannot parse rather than treating it as absent', () => {
    expect(guardRequest({ ...local, origin: 'null' }).allowed).toBe(false);
    expect(guardRequest({ ...local, origin: 'garbage' }).allowed).toBe(false);
  });

  it('refuses a non-loopback Host, which is how DNS rebinding reaches a local port', () => {
    const verdict = guardRequest({
      host: 'attacker.example:3000',
      origin: undefined,
      allowRemote: false,
    });

    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed === false && verdict.reason).toContain('DNS-rebinding');
    expect(verdict.allowed === false && verdict.reason).toContain('--allow-remote');
  });

  it('accepts a bracketed IPv6 loopback Host', () => {
    expect(guardRequest({ host: '[::1]:3000', origin: undefined, allowRemote: false })).toEqual({
      allowed: true,
    });
  });

  it('accepts a request with no Host header at all', () => {
    // HTTP/1.0 clients and some test harnesses omit it; the Origin check is
    // still in force, which is the one that matters for a browser.
    expect(guardRequest({ host: undefined, origin: undefined, allowRemote: false })).toEqual({
      allowed: true,
    });
  });

  it('relaxes both checks under --allow-remote, and only then', () => {
    // At that point the operator has said they put an authenticating proxy in
    // front, and the README says that is the whole of the arrangement.
    expect(
      guardRequest({ host: 'mcp.internal:3000', origin: 'https://ui.internal', allowRemote: true }),
    ).toEqual({ allowed: true });
  });
});

describe('indexBody', () => {
  it('names both endpoints and says what the server is not', () => {
    const body = indexBody({ version: '0.1.0', host: '127.0.0.1', port: 3_000 });

    expect(body).toContain('http://127.0.0.1:3000/mcp');
    expect(body).toContain('http://127.0.0.1:3000/sse');
    expect(body).toContain('not a web application');
    // A port that answers with nothing is indistinguishable from a port that
    // answers with someone's org.
    expect(body).toContain('no authentication of its own');
  });
});
