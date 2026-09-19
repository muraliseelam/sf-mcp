/**
 * Keeps the `VERSION` constant in `src/bin/sf-mcp.ts` in step with package.json.
 *
 * npm runs this as the `version` lifecycle script, which is how a semantic-release
 * run reaches it: `@semantic-release/npm/lib/prepare.js` runs
 * `npm version <next> --no-git-tag-version --allow-same-version`, npm runs `version`
 * scripts for that command, and `npm_package_version` is already the new version by
 * then. `.releaserc.json` lists `src/bin/sf-mcp.ts` among the git plugin's assets, so
 * the rewrite lands in the release commit.
 *
 * This exists because 0.1.1 announced itself as 0.1.0: the binary declared a version
 * of its own and nothing kept the two copies in step. `test/unit/version.test.ts`
 * fails if they ever differ again; this script is what keeps them equal.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const BIN = new URL('../src/bin/sf-mcp.ts', import.meta.url);
const PATTERN = /const VERSION = '([^']+)';/;

const version = process.env.npm_package_version;
if (!version) {
  throw new Error(
    'npm_package_version is not set. Run this through `npm version <v>` (which is what a release does), not directly.',
  );
}

const source = readFileSync(BIN, 'utf8');
const declared = PATTERN.exec(source);
if (!declared) {
  throw new Error(
    `No \`const VERSION = '…';\` found in src/bin/sf-mcp.ts, so the released binary would announce a stale version. Restore that declaration or update scripts/sync-version.mjs.`,
  );
}

if (declared[1] === version) {
  process.stdout.write(`src/bin/sf-mcp.ts already declares ${version}\n`);
} else {
  writeFileSync(BIN, source.replace(PATTERN, `const VERSION = '${version}';`));
  process.stdout.write(`src/bin/sf-mcp.ts VERSION ${declared[1]} -> ${version}\n`);
}
