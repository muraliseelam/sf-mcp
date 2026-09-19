/**
 * The release configuration, checked against the repository it releases.
 *
 * semantic-release only runs in CI, so nothing else here would notice if the config
 * drifted from the files it touches. Two drifts in particular would be silent and
 * expensive:
 *
 *  - `changelogTitle` must be exactly the preamble CHANGELOG.md starts with.
 *    `@semantic-release/changelog` strips that prefix and rewrites it above the new
 *    notes; if it does not match, the release notes are prepended above the title
 *    instead and the file is quietly malformed.
 *  - `src/bin/sf-mcp.ts` must be among the git plugin's assets, because the `version`
 *    lifecycle script rewrites the VERSION constant there. Leave it out and the
 *    published binary announces the previous version — the 0.1.1 bug, again.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

interface ReleaseConfig {
  branches: string[];
  plugins: (string | [string, Record<string, unknown>])[];
}

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const config = JSON.parse(read('.releaserc.json')) as ReleaseConfig;
const changelog = read('CHANGELOG.md');
const workflow = read('.github/workflows/release.yml');
const manifest = JSON.parse(read('package.json')) as { scripts: Record<string, string> };

const pluginName = (plugin: string | [string, Record<string, unknown>]) =>
  typeof plugin === 'string' ? plugin : plugin[0];

const optionsOf = (name: string): Record<string, unknown> => {
  const plugin = config.plugins.find((entry) => pluginName(entry) === name);
  if (plugin === undefined || typeof plugin === 'string') {
    throw new Error(`${name} is not configured with options in .releaserc.json`);
  }
  return plugin[1];
};

describe('.releaserc.json', () => {
  it('releases from main only', () => {
    expect(config.branches).toEqual(['main']);
  });

  it('runs the standard plugin set in order', () => {
    expect(config.plugins.map(pluginName)).toEqual([
      '@semantic-release/commit-analyzer',
      '@semantic-release/release-notes-generator',
      '@semantic-release/changelog',
      '@semantic-release/npm',
      '@semantic-release/github',
      '@semantic-release/git',
    ]);
  });

  it('names a changelogTitle that CHANGELOG.md actually starts with', () => {
    const title = optionsOf('@semantic-release/changelog')['changelogTitle'];

    expect(typeof title).toBe('string');
    expect(changelog.startsWith(title as string)).toBe(true);
  });

  // semantic-release has no notion of 0.x: a breaking change takes it straight to 1.0.0.
  // That is wrong for a package that is still 0.x, and it is not hypothetical — the first
  // automated run computed 1.0.0 from a commit body whose wrapped prose began with the
  // words "breaking change", because the parser matches note keywords case-insensitively.
  // While this package is below 1.0.0, a breaking change is a minor bump.
  it('keeps a breaking change to a minor bump while the package is 0.x', () => {
    expect(optionsOf('@semantic-release/commit-analyzer')['releaseRules']).toEqual([
      { breaking: true, release: 'minor' },
    ]);
  });

  it('commits back every file a release rewrites', () => {
    expect(optionsOf('@semantic-release/git')['assets']).toEqual([
      'CHANGELOG.md',
      'package.json',
      'package-lock.json',
      'src/bin/sf-mcp.ts',
    ]);
  });
});

describe('the version lifecycle script', () => {
  it('is what keeps the binary VERSION in step with package.json', () => {
    // `@semantic-release/npm` runs `npm version <next> --no-git-tag-version
    // --allow-same-version`, and npm runs `version` scripts for that command.
    expect(manifest.scripts['version']).toBe('node scripts/sync-version.mjs');
  });
});

describe('the release workflow', () => {
  it('is unarmed: the release job is skipped unless NPM_TOKEN exists', () => {
    expect(workflow).toContain('NPM_TOKEN: ${{ secrets.NPM_TOKEN }}');
    expect(workflow).toContain("if: needs.armed.outputs.armed == 'true'");
  });

  // GitHub refuses to parse a workflow that reads `secrets` from an `if`, and reports
  // it as a run that failed in 0 s having started no jobs at all. The first version of
  // this file did exactly that and reached main, because nothing here looked.
  it('never reads secrets from an if condition, which GitHub refuses to parse', () => {
    const conditions = workflow.split(/\r?\n/).filter((line) => /^\s*(- )?if:/.test(line));

    expect(conditions.length).toBeGreaterThan(0);
    for (const condition of conditions) {
      expect(condition).not.toContain('secrets.');
    }
  });

  it('fetches the whole history, which semantic-release needs to find the last tag', () => {
    expect(workflow).toContain('fetch-depth: 0');
  });

  it('runs the same gate as CI before releasing anything', () => {
    expect(workflow).toContain('npm run check');
    expect(workflow.indexOf('npm run check')).toBeLessThan(
      workflow.indexOf('npx semantic-release'),
    );
  });
});
