## Purpose

States what the published npm artifact contains and what it must never contain, and how a
version number is produced from the commit history.

## ADDED Requirements

### Requirement: One package provides both front doors

The project SHALL publish a single package, `@muraliseelam/sf-mcp`, providing both the
standalone binary and the `sf` CLI plugin. There SHALL NOT be a second package for the
plugin.

#### Scenario: The package name is consistent

- **WHEN** a reader compares `package.json`, the README install block and the plugin
  installation instructions
- **THEN** all three name `@muraliseelam/sf-mcp`

#### Scenario: Both entry points ship

- **WHEN** the package is packed
- **THEN** it contains the `sf-mcp` binary entry point and the oclif command directory
- **AND** both are produced from the same version

### Requirement: The artifact contains no test, fixture, probe or credential material

The packed artifact SHALL contain the built output and its metadata and nothing else. It
SHALL NOT contain test files, fixtures, benchmark scripts, probe scripts, scratch-org
definitions, `.env` files, or any file containing a token, org id, username or instance URL.

#### Scenario: Packing is audited

- **WHEN** the package is packed
- **THEN** every included path is under the built output directory or is a documented
  top-level metadata file
- **AND** no path matches a test, fixture, benchmark, probe or environment file

#### Scenario: An accidental inclusion fails the check

- **WHEN** a file outside the allowed set would be included
- **THEN** the committed packaging check fails and names the offending path

### Requirement: Versions come from the commit history

Releases SHALL be produced by semantic-release from Conventional Commits, with breaking
changes marked by `!` and a `BREAKING CHANGE:` footer, and the CHANGELOG generated rather
than hand-written.

#### Scenario: A feature commit implies a minor version

- **WHEN** the release configuration is evaluated against a `feat:` commit
- **THEN** it selects a minor version increment

#### Scenario: A breaking change implies a major version

- **WHEN** a commit carries a `BREAKING CHANGE:` footer
- **THEN** the release configuration selects a major version increment

### Requirement: Publication is a deliberate, separate act

The repository SHALL be able to produce a complete dry-run publication without publishing.
The release workflow SHALL NOT publish from an unarmed environment, and no credential for
publication SHALL exist in the repository.

#### Scenario: Dry run succeeds

- **WHEN** `npm publish --dry-run` is run
- **THEN** it completes and lists the files that would be published
- **AND** nothing is uploaded

#### Scenario: No publish credential is present

- **WHEN** the repository is searched for a publication token
- **THEN** none is found, in any file or workflow
