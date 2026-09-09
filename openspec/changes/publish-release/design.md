## Context

`package.json` currently declares `"name": "sf-mcp"`, a `files` array of `["dist",
"oclif.manifest.json", "messages"]`, and an `oclif` block pointing at `./dist/commands`. No
release tooling is configured. See proposal.md for why this needs doing now.

## Goals / Non-Goals

**Goals**

- One package, one version, both front doors.
- A packaging check that fails loudly rather than a `files` array that is merely believed to
  be right.

**Non-Goals**

- Publishing. No npm token exists here and none is added.
- Provenance, signing or a registry other than npm.

## Decisions

### 1. `files` is an allowlist, and it is verified rather than trusted

`files` already allowlists rather than relying on `.npmignore`, which is the right shape. What
is missing is evidence: nobody has looked at what `npm pack` actually produces.

So the change adds a committed check that runs `npm pack --dry-run --json`, reads back every
included path, and fails if any path is outside the allowed set or matches a deny pattern
(test, fixture, bench, probe, `.env`, scratch-org definition). An allowlist plus a denylist is
redundant on purpose: the allowlist is the intent, and the denylist catches the case where
something dangerous ends up _inside_ an allowed directory — a fixture accidentally emitted
into `dist`, for instance, which the allowlist alone would happily ship.

`messages` is in `files` but no such directory exists; the check surfaces that rather than
leaving a stale entry.

### 2. The scope goes on the package, and `publishConfig.access` is explicit

A scoped package defaults to private on npm, and a first publish without
`publishConfig: {"access": "public"}` fails with an error that reads like an authentication
problem. Setting it explicitly is one line and removes a confusing failure from someone
else's first release.

### 3. semantic-release with the default plugin set, plus the changelog and git plugins

`@semantic-release/commit-analyzer`, `release-notes-generator`, `changelog`, `npm` and
`github`, plus `git` to commit the updated `CHANGELOG.md` and `package.json`. This is the
standard configuration and there is no reason to be interesting here.

The existing `CHANGELOG.md` is hand-written. It is kept as the history before automation and
semantic-release appends above it — rewriting past entries to match a generator's format
would be a fiction about how they were produced.

### 4. The release workflow exists but cannot publish here

A GitHub Actions release job is added, gated on the default branch, reading `NPM_TOKEN` from
repository secrets. No token is added to this repository, so the job is inert until someone
arms it deliberately. That is the intended end state for tonight: everything prepared, the
last step left to a human.

### 5. The version stays where it is

`semantic-release` computes the next version from tags at release time; it does not need
`package.json` bumped by hand, and bumping it now would only create a version that was never
released. `src/bin/sf-mcp.ts` carries a hard-coded `VERSION` constant that must be kept in
step — the packaging check asserts it matches `package.json`, so the two cannot drift
silently.

## Risks / Trade-offs

- **`npm pack --dry-run --json` output shape could change across npm versions** → the check
  reads defensively and fails with a message naming what it expected, rather than passing
  vacuously on an unrecognised shape.
- **A denylist can never be complete** → it is a second line behind the allowlist, not the
  primary control, and it is stated as such.
- **An inert release workflow can be mistaken for a working one** → the workflow's own
  comment and the README say it is unarmed and what arming it requires.
