# publish-release

## Why

The package is named `sf-mcp`, which is a placeholder, and nothing about releasing it has
been set up. Before this can be published at all, the artifact needs to be scoped, versioned
by a repeatable process, and audited — because the one thing an MCP server for Salesforce
must never do is ship a fixture, a probe script, an org definition or a token to npm.

## What Changes

- The package is renamed to **`@muraliseelam/sf-mcp`** everywhere: `package.json`, the README
  install block, and the `oclif` plugin block. The `sf` plugin ships from the **same
  package** — one version, one release, two front doors.
- **semantic-release is configured**, driven by the Conventional Commits already in the
  history, producing the CHANGELOG the repository standard requires.
- **The published artifact is audited**: `files`, the built `dist`, and a positive check that
  no fixture, probe script, scratch-org configuration, token or `.env` can be included.
- The change finishes at **`npm publish --dry-run`**.

Nothing is published. No release is created. No tag is pushed.

## Capabilities

### New Capabilities

- `release-packaging`: what the published artifact contains, what it must never contain, and
  how a version is produced.

### Modified Capabilities

None.

## Impact

- `package.json` — name, `files`, `publishConfig`, `oclif` block, release scripts.
- `.releaserc` or equivalent — semantic-release configuration.
- `.github/workflows` — a release job that is not armed with a token here.
- README — the install block and the plugin installation instructions.
- A committed check that fails if the packed artifact contains anything it should not.
