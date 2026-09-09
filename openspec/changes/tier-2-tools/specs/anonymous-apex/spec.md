## Purpose

Lets a model compile and run an anonymous Apex block against an org, behind two-phase
confirmation, with a result that separates a compile failure from a runtime failure and
never returns an unbounded debug log.

## ADDED Requirements

### Requirement: The plan contains the code verbatim

`execute_anonymous_apex` SHALL include the complete Apex body, unmodified, in the change plan
it returns for confirmation. It SHALL NOT summarise, elide or paraphrase the body.

There is no static analysis of anonymous Apex honest enough to summarise it, so the plan
shows the code and the human approves the code.

#### Scenario: Body appears in the plan

- **WHEN** `execute_anonymous_apex` is called without a confirmation token
- **THEN** the returned plan contains the submitted body character for character
- **AND** nothing was executed against the org

### Requirement: The body is capped so the plan can always contain it

`execute_anonymous_apex` SHALL reject a body longer than 10,000 characters with
`INVALID_ARGUMENT`, naming the submitted length and the cap.

The cap exists because the plan must contain the body in full; a body that could not fit a
plan could not be honestly confirmed.

#### Scenario: Oversized body refused

- **WHEN** a body of more than 10,000 characters is submitted
- **THEN** the call fails with `INVALID_ARGUMENT` naming the length and the cap
- **AND** the remediation says to deploy the logic as an Apex class and validate it instead
- **AND** no confirmation token is issued

### Requirement: Compile failure and runtime failure are distinct outcomes

The result SHALL state whether the body compiled. A body that did not compile SHALL report
the compiler's problem text with its line and column and SHALL NOT report a runtime outcome.
A body that compiled and then threw SHALL report the exception message and a reduced stack
trace and SHALL NOT be described as a compile failure.

#### Scenario: Compile failure

- **WHEN** the org reports `compiled: false` with a compile problem at line 3, column 12
- **THEN** the result has `compiled: false` and `succeeded: false`
- **AND** it contains the compile problem, line and column
- **AND** it contains no exception message
- **AND** the next step names correcting the syntax

#### Scenario: Runtime failure

- **WHEN** the org reports `compiled: true, success: false` with an exception and a stack trace
- **THEN** the result has `compiled: true` and `succeeded: false`
- **AND** it contains the exception message and a stack trace reduced to class, method and line
- **AND** it contains no compile problem
- **AND** the next step distinguishes the failure from a syntax error

#### Scenario: Success

- **WHEN** the org reports `compiled: true, success: true`
- **THEN** the result has `compiled: true` and `succeeded: true` and no failure fields

### Requirement: The debug log is opt-in and bounded

The result SHALL NOT contain the org's debug log unless the caller asked for it. When asked
for, the server SHALL return the **tail** of the log within the response budget, and SHALL
state how many bytes were dropped from the front.

A tail is returned rather than a prefix because the exception and the last `System.debug`
lines are at the end.

#### Scenario: No log by default

- **WHEN** `execute_anonymous_apex` executes without `includeDebugLog`
- **THEN** the result contains no log field

#### Scenario: Log tail returned and labelled

- **WHEN** `includeDebugLog` is true and the org returns a log larger than the budget allows
- **THEN** the result contains the trailing portion of the log
- **AND** it states the number of bytes dropped and that they were dropped from the front
- **AND** the whole response still fits the configured response budget

### Requirement: A hostile org response does not crash the tool

The tool SHALL tolerate an execute-anonymous response with missing, null or wrongly-typed
members, reporting what it could read and never presenting an absent field as a known value.

#### Scenario: Null response

- **WHEN** the org's execute-anonymous response is `null`
- **THEN** the call fails with `UPSTREAM_ERROR` naming what was expected
- **AND** it does not report a successful execution

#### Scenario: Wrongly typed members

- **WHEN** `compiled` is the string `"false"` and `diagnostic` is an object rather than an array
- **THEN** the result reports the execution as not compiled
- **AND** it reports no diagnostic it could not read, rather than an empty or invented one
