/**
 * The version the binary announces must be the version npm publishes.
 *
 * `src/bin/sf-mcp.ts` carries a `VERSION` constant because the bundle cannot
 * read package.json at runtime without a JSON import. Two copies of one fact
 * drift, so this test reads both and compares them — the check
 * `openspec/changes/publish-release` asks for as task 3.2.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the announced version', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      version: string;
    };
    const bin = readFileSync(new URL('../../src/bin/sf-mcp.ts', import.meta.url), 'utf8');
    const declared = /const VERSION = '([^']+)';/.exec(bin)?.[1];

    expect(declared).toBe(pkg.version);
  });

  it('is passed into buildServer by both front doors, so clients see it', () => {
    // 0.1.1 announced itself as 0.1.0: the binary declared VERSION and never
    // handed it to the server, which fell back to its own default.
    const bin = readFileSync(new URL('../../src/bin/sf-mcp.ts', import.meta.url), 'utf8');
    const plugin = readFileSync(
      new URL('../../src/commands/mcp/start.ts', import.meta.url),
      'utf8',
    );

    expect(bin).toMatch(/buildServer\(\s*\{[^}]*version: VERSION/);
    expect(plugin).toMatch(/buildServer\(\s*\{[^}]*version: this\.config\.version/);
  });
});
