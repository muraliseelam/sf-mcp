/**
 * What `npm pack` would actually ship, checked rather than believed.
 *
 * `files` in package.json is an allowlist, which is the right shape, but nothing
 * verified what it produces. This reads back the file list `npm pack --dry-run --json`
 * reports and fails if any path is outside the allowed set, or matches a deny pattern.
 *
 * The allowlist and the denylist are redundant on purpose. The allowlist is the intent;
 * the denylist catches something dangerous ending up *inside* an allowed directory — a
 * fixture emitted into `dist/`, say — which the allowlist alone would happily ship.
 * A denylist can never be complete, so it is the second line, not the control.
 *
 * It also asserts the artifact is not empty of the things it must contain, so a build
 * that emitted nothing cannot pass this check vacuously.
 *
 * Run by `npm run check`, after the build. The pure functions are unit-tested in
 * test/unit/packCheck.test.ts; only `main` touches npm.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Paths that may be published: `files` in package.json, plus what npm always includes. */
export const ALLOWED_PREFIXES = ['dist/'];
export const ALLOWED_FILES = ['package.json', 'README.md', 'LICENSE'];

/** Must be present, or the artifact is broken however clean its file list looks. */
export const REQUIRED_FILES = ['package.json', 'README.md', 'LICENSE', 'dist/bin/sf-mcp.js'];

/** Second line: things that must never ship, even from inside an allowed directory. */
export const DENY_PATTERNS = [
  { name: 'test file', pattern: /(^|\/)tests?\/|\.test\.|\.spec\./i },
  { name: 'fixture', pattern: /(^|\/)fixtures?\//i },
  { name: 'benchmark', pattern: /(^|\/)bench(marks?)?\//i },
  { name: 'probe script', pattern: /probe/i },
  { name: 'environment file', pattern: /(^|\/)\.env($|\.)/i },
  { name: 'scratch org definition', pattern: /scratch-def|scratch\.json/i },
  { name: 'CLI auth store', pattern: /(^|\/)\.sfdx\/|(^|\/)\.sf\//i },
];

/**
 * @param {string[]} paths every path `npm pack` plans to include
 * @returns {{ notAllowed: string[], denied: {path: string, reason: string}[], missing: string[] }}
 */
export function inspectPackedFiles(paths) {
  const notAllowed = paths.filter(
    (path) => !ALLOWED_FILES.includes(path) && !ALLOWED_PREFIXES.some((p) => path.startsWith(p)),
  );

  const denied = [];
  for (const path of paths) {
    const hit = DENY_PATTERNS.find((rule) => rule.pattern.test(path));
    if (hit) {
      denied.push({ path, reason: hit.name });
    }
  }

  const missing = REQUIRED_FILES.filter((required) => !paths.includes(required));

  return { notAllowed, denied, missing };
}

/**
 * `npm pack --dry-run --json` prints an array of one entry with a `files` array of
 * `{ path }`. Read it defensively: an unrecognised shape must fail loudly rather than
 * pass as an empty file list.
 *
 * @param {string} stdout
 * @returns {string[]}
 */
export function parsePackJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (cause) {
    throw new Error(`\`npm pack --dry-run --json\` did not print JSON: ${String(cause)}`, {
      cause,
    });
  }

  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error(
      '`npm pack --dry-run --json` printed no `files` array. npm may have changed its output shape; scripts/pack-check.mjs needs updating rather than skipping.',
    );
  }

  return entry.files.map((file) => {
    if (typeof file?.path !== 'string') {
      throw new Error(
        `\`npm pack --dry-run --json\` listed a file with no path: ${JSON.stringify(file)}`,
      );
    }
    return file.path.replaceAll('\\', '/');
  });
}

/** @param {{notAllowed: string[], denied: {path: string, reason: string}[], missing: string[]}} report */
export function formatReport({ notAllowed, denied, missing }) {
  const lines = [];
  for (const path of notAllowed) {
    lines.push(`  not in the allowlist: ${path}`);
  }
  for (const { path, reason } of denied) {
    lines.push(`  ${reason} would be published: ${path}`);
  }
  for (const path of missing) {
    lines.push(`  missing from the artifact: ${path}`);
  }
  return lines.join('\n');
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const stdout = execFileSync('npm', ['pack', root, '--dry-run', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });

  const paths = parsePackJson(stdout);
  const report = inspectPackedFiles(paths);

  if (report.notAllowed.length || report.denied.length || report.missing.length) {
    process.stderr.write(
      `npm pack would publish something it must not:\n${formatReport(report)}\n`,
    );
    process.exit(1);
  }

  process.stdout.write(`pack-check: ${paths.length} files, all allowed\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
