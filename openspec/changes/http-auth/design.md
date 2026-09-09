## Context

`guardRequest` in `src/transports/httpRouting.ts` is pure and already decides admission from
`{host, origin, allowRemote}`. It short-circuits to `{allowed: true}` the moment
`allowRemote` is set, which is the hole. `src/transports/http.ts` calls it once per request,
before routing. See proposal.md for why this matters.

## Goals / Non-Goals

**Goals**

- The admission decision stays pure and in one tested place.
- The loopback path is byte-for-byte the behaviour it has today.
- A misconfiguration is a startup failure, not a runtime surprise.

**Non-Goals**

- Per-user authentication, OAuth, or any identity model. One shared secret.
- TLS termination. That is the reverse proxy's job, and the README says so.
- Rate limiting or lockout on repeated bad tokens.

## Decisions

### 1. The token is configured, never generated

The server does not mint a token and print it. A generated token would have to be
communicated to the client somehow, and the obvious channel — stdout or a log line — is
exactly what the "never log the token" requirement forbids. So the operator supplies it, via
`--http-auth-token <token>` or `SF_MCP_HTTP_AUTH_TOKEN`, and the environment variable is the
documented preference because a flag is visible in `ps` output.

A minimum length is enforced (32 characters) with a refusal that names `openssl rand -hex 32`
as the way to produce one. A four-character shared secret on a network interface is not a
control, and accepting one would let an operator believe they had one.

### 2. `--allow-remote` without a token is a startup failure, and so is the reverse

Both directions are configuration mistakes and both are caught in `parseConfig`, which is
pure and already throws `ConfigError` for exactly this class of problem.

A token _without_ `--allow-remote` is refused rather than ignored because silently ignoring
it is how an operator ends up believing a loopback server is authenticated. The message names
both fixes.

### 3. The auth check joins `guardRequest`, it does not sit beside it

`guardRequest` gains the request's `Authorization` header and the configured token, and
returns the same `GuardVerdict` plus a status to send. Keeping one function means there is
one place that decides whether a request reaches an authenticated Salesforce session, and it
stays unit-testable without a socket.

The verdict grows a `status` (401 vs 403) because the two refusals mean different things to a
client: 403 is "you are not allowed to ask from there", 401 is "you did not present a
credential".

### 4. Constant-time comparison over the raw bytes

`crypto.timingSafeEqual` requires equal-length buffers and throws otherwise, which would leak
length through an exception path. Both sides are hashed with SHA-256 first and the digests
compared — equal length by construction, and the comparison is constant-time over a value
that reveals nothing about the token. This is the standard shape and avoids a length branch.

### 5. Refusals name the failure without echoing the credential

The 401 body says a bearer token is required and what header shape is expected. It never
includes a supplied token, not even truncated: a prefix of a secret is still a secret. The
log line records that a request was refused and why, with no token material.

## Risks / Trade-offs

- **A shared secret is weak authentication** → stated plainly in the README limitations
  rather than dressed up. It closes the actual hole, which is "anyone who can reach the port
  owns the org".
- **The token is in the operator's environment** → documented as the preferred channel
  precisely because the alternative, a flag, is worse; `ps` shows argv.
- **Adding a parameter to `guardRequest` touches an existing tested function** → the existing
  tests keep passing unchanged when `allowRemote` is false, which is the regression that
  matters, and new cases cover the remote path.
