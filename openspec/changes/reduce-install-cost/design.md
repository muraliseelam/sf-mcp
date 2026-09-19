## Context

`npx -y sf-mcp-server` installs 352 packages, 92 MB, before the server prints anything. The
MCP SDK's default request timeout is 60 seconds (`DEFAULT_REQUEST_TIMEOUT_MSEC` in
`shared/protocol.js`), and cold launches have measured 50.9 s to 115.4 s. See proposal.md for
the per-dependency measurements this rests on.

Nothing here is about making the server faster once it is running: a warm launch is 1.7–5.2 s
and a clone is 1.5 s. This is only about what a first launch has to download.

## Goals / Non-Goals

**Goals**

- Fewer packages on the npx path, without giving up either front door.
- Every number in the documents re-measured after the change, including the ones that do not
  improve.

**Non-Goals**

- Vendoring or bundling the Salesforce libraries. Considered below and rejected for now.
- Dropping `@salesforce/apex-node` or `@salesforce/source-deploy-retrieve`: both are imported
  and do work this server would otherwise reimplement, which §12 already forbids.
- Any promise about first-launch time. The evidence so far does not support one (see Risks).

## Decisions

### 1. Build the `sf` command on `@oclif/core`, not `@salesforce/sf-plugins-core`

`@salesforce/sf-plugins-core` brings 110 packages, 101 of which nothing else needs.
`@oclif/core` — the actual plugin contract — is 37 of them. The difference is largely the
`@inquirer/*` prompt stack and its dependencies.

An MCP server cannot use an interactive prompt. `sf mcp start` speaks JSON-RPC on stdout; a
prompt there corrupts the stream, which is why the command already takes every input as a
flag and why a test asserts the JSON-RPC response is the only thing on stdout.

What `SfCommand` provides and a bare `Command` does not: `--json` handling, the standard
error envelope, spinners and a few Salesforce-specific flag types. This command uses flags
that are all plain strings and booleans, and it writes its own output, so the surface to
replace is small — but it is not zero, and the `--json` behaviour is a contract the CLI's
users rely on.

### 2. The contract is what the tests must pin, not the base class

Before the swap, the current `sf mcp start` behaviour is captured as tests: every flag it
accepts, `--help` output, `--json`, the exit code for a bad flag combination, and the
"JSON-RPC response is the only thing on stdout" property. Those tests must pass unchanged
after the swap. If a behaviour cannot be reproduced on `@oclif/core` without reimplementing
a meaningful part of `SfCommand`, the swap is abandoned and this document says so.

### 3. Bundling is not the answer here, and the reason is now measured rather than assumed

`tsup.config.ts` sets `skipNodeModulesBundle: true` with the comment that Salesforce packages
read files relative to their own install location. That claim was never tested. What is now
known: the runtime tree contains **no native modules** (`find node_modules -name '*.node'`
returns nothing), so bundling is not blocked by binaries.

It is still rejected for this change, for two reasons. `@salesforce/source-deploy-retrieve`
loads its metadata registry from JSON on disk and `@salesforce/core` loads message bundles
the same way, so a bundle would have to carry those assets and keep their relative paths —
which is a packaging problem with a long tail of silent failures, each one a tool that works
until it touches an unusual metadata type. And it would not help much: the install cost is
dominated by the number of packages npm resolves and extracts, and a bundle still has to
ship the same bytes.

If the swap in decision 1 is not enough, the next thing to measure is a bundle of the leaf
dependencies only — `zod`, `fast-xml-parser`, the MCP SDK — which read nothing from disk.

### 4. Measure with repeats, and publish the spread

The single-run numbers collected so far range from 50.9 s to 115.4 s for the same kind of
launch, so a single before/after pair proves nothing. Any claim about first-launch time must
come from at least three cold runs on each side, reported with their spread, and if the
spread swallows the difference the document says exactly that.

## Risks / Trade-offs

- **`--json` is a contract.** `SfCommand` implements it; losing it silently would break
  anyone piping `sf mcp start --json`. Mitigated by decision 2: tests first, swap second.
- **The measurement may not move.** 64 fewer packages out of 352 may not show up against the
  variance in network and disk. That is an acceptable outcome for the change — a smaller
  dependency surface is worth having on its own — but it must not be reported as a speedup
  that was not observed.
- **A future `sf` plugin requirement may need `SfCommand`.** If the CLI team makes
  `sf-plugins-core` mandatory rather than conventional, this has to be reverted; the plugin
  contract is theirs, not ours.
