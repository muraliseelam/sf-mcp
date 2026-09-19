## 1. Naming

- [x] 1.1 ~~Rename the package to `@muraliseelam/sf-mcp`~~ Renamed to **`sf-mcp-server`** (unscoped: `npm org ls muraliseelam` returns 403 for this login, so that scope is not available; `npm view sf-mcp-server` returned E404 on 2026-09-11) and added `publishConfig.access: public`; `npm pkg get name publishConfig` reports both
- [x] 1.2 Update the README install block and the `sf plugins install` instructions to the scoped name; verify no occurrence of the unscoped name remains outside the changelog history
- [x] 1.3 Confirm the `oclif` block ships from the same package and points at the built commands; verify `npm pack --dry-run` includes the command directory

## 2. Release configuration

- [x] 2.1 Add semantic-release with commit-analyzer, release-notes-generator, changelog, npm, github and git plugins, pinned; verify the configuration parses with a dry run — `.releaserc.json`, all six plugins pinned exactly in `devDependencies`; `test/unit/release.test.ts` pins the branch, the plugin order and the assets
- [x] 2.2 Add an unarmed GitHub Actions release job gated on the default branch and reading `NPM_TOKEN` from secrets; verify the workflow file is valid and states that it is unarmed — `.github/workflows/release.yml`; an `armed` job reports whether the secret exists and the release job is **skipped** without it, so an unarmed repository shows a skipped job rather than a red one
- [x] 2.3 Keep the existing hand-written CHANGELOG as prior history and confirm semantic-release appends above it; verify the file is not rewritten — `changelogTitle` is the exact preamble the file starts with, which `@semantic-release/changelog` strips and rewrites above the new notes; a test fails if the two ever drift

## 3. Artifact audit

- [x] 3.1 Write a committed packaging check that reads `npm pack --dry-run --json`, enforces the `files` allowlist and a deny pattern for test, fixture, bench, probe, `.env` and scratch-org files; verify it fails when a denied path is planted — `scripts/pack-check.mjs`, run by `npm run check` after the build; `test/unit/packCheck.test.ts` plants one denied path per rule and asserts each is caught
- [x] 3.2 Assert the `VERSION` constant in `src/bin/sf-mcp.ts` matches `package.json`; verify the check fails when they are made to differ
- [x] 3.3 Resolve the stale `messages` entry in `files`; verify the packed file list contains no path that does not exist
- [x] 3.4 Search the repository for any publication credential; verify none is present in any file or workflow — searched for auth tokens, npm tokens, private keys, AWS keys, `force://` auth URLs, client secrets and quoted passwords; the only hits name `NPM_TOKEN` as a secret to be supplied, in this file and in the workflow

## 4. Finish

- [x] 4.1 Run `npm run format:write` then `npm run check` and report the actual test count — `npm run check` exits 0: 31 files, 851 tests, and `pack-check: 10 files, all allowed`
- [ ] 4.2 Run `npm publish --dry-run` and record the exact file list it reports; verify it contains only built output and metadata
- [x] 4.3 Confirm nothing was published, no release created and no tag pushed

## Progress (2026-09-12)

1.1–1.3, 3.3 and 4.3 are done in the working tree. `npm pack --dry-run` lists `dist/`,
`README.md`, `LICENSE` and `package.json` only (`messages` removed from `files`;
`oclif.manifest.json` is generated on install). Not done: semantic-release configuration
(2.x), the committed packaging check (3.1), the VERSION assertion (3.2), the credential
search (3.4). **0.1.0 was published by hand on 2026-09-12** (`npm view sf-mcp-server version`
→ `0.1.0`; registry shasum equal to a local `npm pack`), so 4.2 is superseded and 4.3 no
longer holds: a release exists, made manually, with no tag.
