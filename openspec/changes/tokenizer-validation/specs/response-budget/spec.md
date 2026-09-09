## Purpose

States what the per-response token budget guarantees to a caller, and what evidence must
exist before this project publishes any figure about how accurate that guarantee is.

## ADDED Requirements

### Requirement: The byte-per-token constant is conservative for every payload shape emitted

The estimator SHALL use a bytes-per-token constant that is at or below the smallest measured
bytes-per-token ratio across every payload shape this server emits. A constant above that
ratio would under-count tokens and let a response exceed the caller's budget.

The measurement SHALL cover SOQL result rows, describe field lists, metadata listings, Apex
source, Flow step lists, and error envelopes.

#### Scenario: Estimate is never below the true token count

- **WHEN** any fixture payload is measured with a real tokenizer
- **THEN** the estimator's token count for that payload is greater than or equal to the
  tokenizer's count

#### Scenario: A shape that breaks the constant forces a change

- **WHEN** any measured payload shape yields a bytes-per-token ratio below the configured constant
- **THEN** the constant is lowered to at or below the smallest measured ratio
- **AND** the change states which shape forced it

### Requirement: The measurement is reproducible from the repository

The measurement SHALL be produced by a script committed to this repository, runnable by a
reader with no access to anything not in the repository, and reporting the worst case rather
than only an average.

#### Scenario: A reader can reproduce the figure

- **WHEN** a reader runs the committed benchmark script
- **THEN** it reports, per payload shape, the minimum, median and maximum bytes per token
- **AND** it reports the overall minimum, identified by the shape that produced it
- **AND** it states whether the configured constant is safe against that minimum

### Requirement: No accuracy figure is published without a measurement

Documentation SHALL NOT state a token-estimation accuracy figure that was not produced by the
committed script. If the measurement cannot be produced, documentation SHALL say that it has
not been measured and why, rather than offer an estimate.

#### Scenario: Measurement unavailable

- **WHEN** no tokenizer can be run in the build environment
- **THEN** the constant is left unchanged
- **AND** the README states that the ratio has not been validated against a real tokenizer,
  and what would be required to validate it
- **AND** no figure appears
