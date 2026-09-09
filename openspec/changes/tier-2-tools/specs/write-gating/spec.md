## Purpose

Defines how a tool that can change an org is admitted at all: which flag registers it, when
a production org refuses it, and the two-phase confirmation contract that stands between a
model asking for a change and the org receiving one.

## ADDED Requirements

### Requirement: Tier ceiling controls registration

The server SHALL register only tools at or below the configured tier ceiling. A tool above
the ceiling SHALL NOT appear in `tools/list` and SHALL NOT be callable.

The ceiling is `read` by default, `side-effecting` with `--allow-write`, and `mutating` with
`--allow-write` **and** `--allow-mutating`.

#### Scenario: Mutating tools absent by default

- **WHEN** the server starts with no flags
- **THEN** `tools/list` contains neither `execute_anonymous_apex` nor `dml_records`

#### Scenario: Mutating tools absent with only --allow-write

- **WHEN** the server starts with `--allow-write` alone
- **THEN** `tools/list` contains `deploy_validate` and `run_apex_tests`
- **AND** it contains neither `execute_anonymous_apex` nor `dml_records`

#### Scenario: Mutating tools present with both flags

- **WHEN** the server starts with `--allow-write --allow-mutating`
- **THEN** `tools/list` contains `execute_anonymous_apex` and `dml_records`

#### Scenario: The flag is named in the server instructions

- **WHEN** a mutating tool is withheld
- **THEN** the server `instructions` name the withheld tools and state that
  `--allow-mutating` would enable them

#### Scenario: --allow-mutating alone is refused at startup

- **WHEN** the server is started with `--allow-mutating` and without `--allow-write`
- **THEN** startup fails with a configuration error stating that the flag has no effect on
  its own and naming `--allow-write` as the fix
- **AND** no server is started

### Requirement: Production orgs refuse writes unless explicitly allowed

A tool above the read tier SHALL refuse to act against a production org unless the server
was started with `--allow-production-write`. An org whose identity could not be determined
SHALL be treated as production, and the refusal SHALL say that it was assumed rather than
determined.

The refusal SHALL happen before any side effect is enqueued and before any confirmation
token is issued.

#### Scenario: Production org refused

- **WHEN** a mutating tool is called against an org reporting `IsSandbox: false` with no
  trial expiry, and the server was started without `--allow-production-write`
- **THEN** the call fails with `PRODUCTION_WRITE_NOT_ALLOWED` naming the org alias and id
- **AND** no confirmation token is issued
- **AND** the org receives no write call

#### Scenario: Unidentifiable org treated as production

- **WHEN** the `Organization` query fails and a mutating tool is called
- **THEN** the call fails with `PRODUCTION_WRITE_NOT_ALLOWED`
- **AND** the message states that the org could not be identified and was therefore treated
  as production

### Requirement: Mutating tools require two-phase confirmation

Every mutating tool SHALL accept an optional `confirmationToken`. Called without one, it
SHALL compute a change plan, execute nothing, and return the plan with a confirmation token
and an expiry. Called with one, it SHALL recompute the plan from the current arguments and
execute only if the token matches that plan.

The returned preview SHALL NOT be an error result: it is a successful call that did nothing.

#### Scenario: First call previews and does not execute

- **WHEN** a mutating tool is called without `confirmationToken`
- **THEN** the result is not an error
- **AND** it contains a plan listing every effect, a `confirmationToken` and an `expiresAt`
- **AND** the org received no write call

#### Scenario: Matching token executes

- **WHEN** the tool is called again with the same arguments and the returned token
- **THEN** the change is executed exactly once

### Requirement: A confirmation token is single-use

A confirmation token SHALL be accepted at most once. A second call presenting the same token
SHALL be refused whether or not the first call succeeded.

#### Scenario: Replay refused

- **WHEN** a token is used successfully and the identical call is repeated
- **THEN** the second call fails with `CONFIRMATION_MISMATCH` stating that the token has
  already been used
- **AND** the org receives no second write call

#### Scenario: Token burned even when the plan no longer matches

- **WHEN** a token is presented alongside arguments that produce a different plan
- **THEN** the call fails with `CONFIRMATION_MISMATCH`
- **AND** presenting that same token again also fails, because it was consumed

### Requirement: A confirmation token expires

A confirmation token SHALL be rejected once more than five minutes have passed since it was
issued, measured against the server's injected clock.

#### Scenario: Expired token refused

- **WHEN** a token is presented more than five minutes after it was issued
- **THEN** the call fails with `CONFIRMATION_EXPIRED` naming the expiry time
- **AND** the remediation says to call again without a token to obtain a fresh plan
- **AND** the org receives no write call

### Requirement: A confirmation token is bound to one org

A confirmation token SHALL be usable only against the org it was issued for, identified by
its 18-character org id. A token issued against a sandbox SHALL NOT execute against a
production org, or against any other org.

#### Scenario: Token presented against a different org

- **WHEN** a token issued against org A is presented with `targetOrg` naming org B
- **THEN** the call fails with `CONFIRMATION_MISMATCH` naming both the org the token was
  issued for and the org it was presented against
- **AND** neither org receives a write call

#### Scenario: Tokens do not survive a restart

- **WHEN** a token issued by one server process is presented to a new process
- **THEN** the call fails with `CONFIRMATION_MISMATCH`

### Requirement: A plan is never truncated

A change plan SHALL be emitted complete or not at all. When a plan does not fit the response
budget, the call SHALL fail with `RESULT_TOO_LARGE` rather than return a plan with effects
omitted.

#### Scenario: Oversized plan refused

- **WHEN** a preview's effects do not fit the configured response budget
- **THEN** the call fails with `RESULT_TOO_LARGE`
- **AND** the remediation names narrowing the request or raising `--max-response-tokens`
- **AND** no partial plan and no confirmation token are returned
