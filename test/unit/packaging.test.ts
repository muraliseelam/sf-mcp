/**
 * What `npx` will actually run. Packaging, not behaviour — but the documented
 * install is `npx -y sf-mcp-server`, so the bin npm picks is the command every
 * client configured that way ends up running.
 *
 * `npx sf-mcp-server` does not run "the package". It resolves one bin name and
 * runs that, using this rule from npm's own `libnpmexec/lib/get-bin-from-manifest.js`:
 *
 * ```js
 * const bin = mani.bin || {}
 * if (new Set(Object.values(bin)).size === 1) {
 *   return Object.keys(bin)[0]
 * }
 * const name = mani.name.replace(/^@[^/]+\//, '')
 * if (bin[name]) { return name }
 * throw new Error('could not determine executable to run')
 * ```
 *
 * Read the first branch carefully: when every bin points at the **same file**,
 * npm does not look for the package name at all — it returns whichever key was
 * written first. 0.1.1 added a second bin, `sf-mcp-server`, aliasing the same
 * file as `sf-mcp`, on the assumption that npm would prefer the one matching
 * the package. It does not. The set had one distinct value, so npm kept
 * returning `sf-mcp`.
 *
 * Whether that caused the one Windows launch failure on record (`'sf-mcp' is
 * not recognized`, round 5 in docs/USER-TESTING.md) is not known. In the launch
 * check recorded there, 0.1.0 to 0.1.2 all started through `npx -y` on Windows.
 * A single bin makes npm's answer independent of key order; it is not a proven
 * fix for that failure.
 *
 * The test below runs npm's rule against this package's real manifest and
 * requires the answer to be the package's own name. An alias added later — or
 * a bin renamed, or the package renamed — changes what npx runs, and fails here
 * before it ships.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Manifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  files?: string[];
}

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest;

/** npm's rule, verbatim in behaviour. Returns `null` where npm throws. */
function binNpxWouldRun(mani: Manifest): string | null {
  const bin = mani.bin ?? {};
  if (new Set(Object.values(bin)).size === 1) {
    return Object.keys(bin)[0] ?? null;
  }
  const name = mani.name.replace(/^@[^/]+\//, '');
  return bin[name] === undefined ? null : name;
}

describe('what npx runs', () => {
  it('resolves to the package name, so `npx sf-mcp-server` starts the server', () => {
    expect(binNpxWouldRun(manifest)).toBe(manifest.name);
  });

  it('would not resolve to the package name if a bin aliased the same file', () => {
    // The exact shape 0.1.1 and 0.1.2 shipped (`npm view sf-mcp-server@0.1.2 bin`).
    // Kept to show what the rule does with it: npx runs `sf-mcp`, not the package name.
    const aliased: Manifest = {
      name: 'sf-mcp-server',
      version: '0.0.0',
      bin: { 'sf-mcp': './dist/bin/sf-mcp.js', 'sf-mcp-server': './dist/bin/sf-mcp.js' },
    };

    expect(binNpxWouldRun(aliased)).toBe('sf-mcp');
    expect(binNpxWouldRun(aliased)).not.toBe(aliased.name);
  });

  it('declares exactly one bin, so there is nothing for npm to choose between', () => {
    expect(Object.keys(manifest.bin ?? {})).toEqual(['sf-mcp-server']);
  });

  it('points that bin at a file the build actually emits', () => {
    const target = manifest.bin?.['sf-mcp-server'];

    expect(target).toBe('./dist/bin/sf-mcp.js');
    // `files` must ship it, or the bin is a dangling reference once published.
    expect(manifest.files).toContain('dist');
  });
});
