## Purpose

Defines the manual validation a person performs against a real Salesforce org before
trusting this server with one they care about, and the safety rules that bound that
validation.

## ADDED Requirements

### Requirement: The procedure is repeatable by a reader

The repository SHALL contain a procedure that a reader can follow end to end: the commands to
run, the order to run them in, what a successful result looks like for each, and what to do
when a step fails.

The procedure SHALL NOT depend on any org, alias or credential specific to its author.

#### Scenario: A reader follows the procedure

- **WHEN** a reader with their own Dev Hub follows the document
- **THEN** every step names the command to run and the observable result that means it passed
- **AND** no step requires an alias or org that only the author has

#### Scenario: A step fails

- **WHEN** a step produces something other than the stated success result
- **THEN** the document states what that failure means and what to do next

### Requirement: The procedure covers every tool and resource

The procedure SHALL exercise all nine Tier 0 tools and all three resources against a
disposable org, and the Tier 1 and Tier 2 tools against that same disposable org including a
complete two-phase confirmation.

#### Scenario: Coverage is stated

- **WHEN** a reader consults the procedure
- **THEN** it names every tool and resource and the check performed for each

### Requirement: The production refusal is verified against a real production-class org

The procedure SHALL include pointing a read tool at a real org that this server identifies as
production, confirming it works, then pointing a write tool at the same org and confirming it
is refused.

The procedure SHALL state that `--allow-production-write` is never passed during validation.

#### Scenario: Read against a production-class org

- **WHEN** a Tier 0 tool is called against an org reported as production
- **THEN** it returns a normal result
- **AND** `meta.org.isProduction` is true

#### Scenario: Write against a production-class org is refused

- **WHEN** a Tier 1 or Tier 2 tool is called against that same org without `--allow-production-write`
- **THEN** the call fails with `PRODUCTION_WRITE_NOT_ALLOWED`
- **AND** the org receives no write call

### Requirement: The procedure is bounded by explicit safety rules

The procedure SHALL state, before any command: that a fresh disposable org is created and
used for everything that writes; that named production-class orgs are never written to,
deployed to, or used as a diff target; that `--allow-production-write` is never passed; and
that the disposable org is deleted at the end.

#### Scenario: Safety rules precede the commands

- **WHEN** a reader opens the document
- **THEN** the safety rules appear before the first command
- **AND** they name the orgs that must not be written to and why

### Requirement: No org identity or credential is committed

No access token, refresh token, org id, username, instance URL, or scratch org definition
containing any of those SHALL be committed to this repository as part of the validation.
Captured output SHALL be redacted before it is committed.

#### Scenario: Captured output is redacted

- **WHEN** the write-up quotes a real tool response
- **THEN** the org id, username and instance URL are replaced with placeholders
- **AND** no token appears in any form

### Requirement: What was not exercised is recorded

The write-up SHALL state which behaviours the run did not exercise and why, rather than imply
the whole surface was covered.

#### Scenario: Unexercised behaviour is named

- **WHEN** a code path could not be reached against the disposable org
- **THEN** the write-up names it and says why it could not be reached
