/**
 * The packaging check, on synthetic file lists. The real `npm pack --dry-run` runs in
 * `npm run check` after the build (`scripts/pack-check.mjs`); nothing here spawns npm,
 * so these stay fast and cannot depend on a build having happened.
 */

import { describe, expect, it } from 'vitest';

import { formatReport, inspectPackedFiles, parsePackJson } from '../../scripts/pack-check.mjs';

/** What `npm pack` reports for this package today. */
const SHIPPED = ['package.json', 'README.md', 'LICENSE', 'dist/bin/sf-mcp.js', 'dist/index.js'];

const DENIED = [
  { path: 'dist/fixtures/orgFixtures.js', reason: 'fixture' },
  { path: 'dist/tools.test.js', reason: 'test file' },
  { path: 'dist/bench/throughput.js', reason: 'benchmark' },
  { path: 'dist/probe-org.js', reason: 'probe script' },
  { path: '.env', reason: 'environment file' },
  { path: 'config/project-scratch-def.json', reason: 'scratch org definition' },
  { path: 'dist/.sfdx/auth.json', reason: 'CLI auth store' },
];

describe('inspectPackedFiles', () => {
  it('passes the artifact this package ships', () => {
    expect(inspectPackedFiles(SHIPPED)).toEqual({ notAllowed: [], denied: [], missing: [] });
  });

  it('refuses a path outside the allowlist', () => {
    expect(inspectPackedFiles([...SHIPPED, 'openspec/project.md']).notAllowed).toEqual([
      'openspec/project.md',
    ]);
  });

  for (const { path, reason } of DENIED) {
    it(`refuses ${path}, even where the allowlist would permit it`, () => {
      expect(inspectPackedFiles([...SHIPPED, path]).denied).toContainEqual({ path, reason });
    });
  }

  it('reports what is missing rather than passing an artifact with no build in it', () => {
    expect(inspectPackedFiles(['package.json']).missing).toEqual([
      'README.md',
      'LICENSE',
      'dist/bin/sf-mcp.js',
    ]);
  });
});

describe('parsePackJson', () => {
  it('reads the reported paths and normalises Windows separators', () => {
    const stdout = JSON.stringify([
      { files: [{ path: 'dist\\bin\\sf-mcp.js' }, { path: 'package.json' }] },
    ]);

    expect(parsePackJson(stdout)).toEqual(['dist/bin/sf-mcp.js', 'package.json']);
  });

  it('fails on an unrecognised shape rather than reporting an empty artifact', () => {
    expect(() => parsePackJson('{"ok":true}')).toThrow(/no `files` array/);
    expect(() => parsePackJson('not json at all')).toThrow(/did not print JSON/);
    expect(() => parsePackJson(JSON.stringify([{ files: [{ size: 1 }] }]))).toThrow(/no path/);
  });
});

describe('formatReport', () => {
  it('names every violation and the reason for it', () => {
    const text = formatReport(
      inspectPackedFiles([...SHIPPED, 'dist/fixtures/orgFixtures.js', 'secrets.txt']),
    );

    expect(text).toContain('fixture would be published: dist/fixtures/orgFixtures.js');
    expect(text).toContain('not in the allowlist: secrets.txt');
  });
});
