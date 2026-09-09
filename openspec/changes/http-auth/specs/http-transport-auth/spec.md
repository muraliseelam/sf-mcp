## Purpose

States which HTTP requests are allowed to reach a server that holds an authenticated
Salesforce session, covering both the loopback default and the authenticated remote mode.

## ADDED Requirements

### Requirement: Remote mode requires a configured bearer token

The server SHALL refuse to start when `--allow-remote` is set and no bearer token has been
configured. The refusal SHALL name both the flag and the environment variable that would
supply one, and SHALL exit non-zero without binding a port.

The server SHALL NOT start in remote mode with a warning in place of a token.

#### Scenario: Remote without a token refuses to start

- **WHEN** the server is started with `--http --allow-remote` and no token in flags or environment
- **THEN** startup fails with a configuration error
- **AND** the message names both the flag and the environment variable that supply a token
- **AND** no port is bound

#### Scenario: Remote with a token starts

- **WHEN** the server is started with `--http --allow-remote` and a token supplied
- **THEN** the server starts and binds the requested host and port

#### Scenario: A token without remote mode is refused

- **WHEN** a token is configured but `--allow-remote` is not set
- **THEN** startup fails stating that the token would not be enforced on a loopback-only server
- **AND** the message names dropping the token or adding `--allow-remote` as the two fixes

### Requirement: Every request in remote mode carries a bearer token

When `--allow-remote` is set, the server SHALL admit a request only if it carries an
`Authorization: Bearer <token>` header whose token matches the configured one. This applies
to every endpoint that reaches the MCP server, including the streamable HTTP endpoint, the
SSE stream and the SSE message endpoint.

A request that fails this check SHALL receive `401` with a JSON-RPC error body, and SHALL NOT
reach the MCP server.

#### Scenario: Missing header refused

- **WHEN** a request arrives in remote mode with no `Authorization` header
- **THEN** the response status is 401
- **AND** the body states that a bearer token is required
- **AND** no MCP session is created

#### Scenario: Wrong token refused

- **WHEN** a request arrives with a bearer token that does not match
- **THEN** the response status is 401
- **AND** the response body does not contain either the supplied or the configured token

#### Scenario: Wrong scheme refused

- **WHEN** the `Authorization` header uses a scheme other than `Bearer`
- **THEN** the response status is 401 and the body names the expected scheme

#### Scenario: Correct token admitted

- **WHEN** a request arrives with the matching bearer token
- **THEN** the request is handled normally

#### Scenario: The SSE endpoints are covered

- **WHEN** an unauthenticated request is made to the SSE stream endpoint or the SSE message endpoint in remote mode
- **THEN** the response status is 401 and no session is opened

### Requirement: The token is never disclosed

The server SHALL NOT write the configured token, or a token supplied by a client, to any log
or any response body, at any verbosity. Token comparison SHALL be constant-time with respect
to the token contents.

#### Scenario: Refusal is not logged with the token

- **WHEN** a request is refused for a bad token
- **THEN** neither the configured token nor the supplied token appears in the log line
- **AND** neither appears in the response body

#### Scenario: Startup does not echo the token

- **WHEN** the server starts in remote mode
- **THEN** no log line contains the configured token

### Requirement: The loopback default is unchanged

When `--allow-remote` is not set, the server SHALL bind loopback only, SHALL require no
bearer token, and SHALL apply the existing `Host` and `Origin` checks exactly as before.

#### Scenario: Loopback needs no token

- **WHEN** a request arrives on a loopback-bound server without `--allow-remote` and with no `Authorization` header
- **THEN** the request is handled normally

#### Scenario: Cross-origin request still refused on loopback

- **WHEN** a request arrives on loopback with an `Origin` of another site
- **THEN** the request is refused with 403 as it is today

### Requirement: Authentication is stated honestly, including its limits

Documentation SHALL state what the bearer token protects and what it does not: that it is a
shared secret rather than per-user authentication, that it carries no authorization or
audit distinction between callers, and that it provides no transport confidentiality without
TLS in front.

#### Scenario: The limitation is stated

- **WHEN** a reader consults the README's limitations
- **THEN** it states that remote mode requires a bearer token
- **AND** it states that the token is a single shared secret, is not per-user, and needs TLS
  in front to be confidential
