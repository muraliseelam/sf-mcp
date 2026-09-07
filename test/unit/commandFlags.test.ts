/**
 * The `sf mcp start` flag translation. DESIGN.md §6, and Q2 as decided.
 *
 * Q2: the plugin ships in the *same package* as the npx binary. That is only
 * worth anything if the two front doors genuinely share one parser, so these
 * tests round-trip oclif flags through `parseConfig` and assert the result
 * matches what the npx entry would have produced from the same intent. A second
 * parser would mean a second set of defaults, silently diverging.
 */

import { describe, expect, it } from 'vitest';

import { parseConfig } from '../../src/config.js';
import { toArgv } from '../../src/commands/mcp/start.js';
import { SafetyTier } from '../../src/safety/tiers.js';

const BASE = {
  'allow-write': false,
  'allow-production-write': false,
  'max-response-tokens': 6_000,
  telemetry: false,
  'telemetry-print': false,
};

function configFrom(flags: Parameters<typeof toArgv>[0]) {
  return parseConfig({ argv: toArgv(flags), env: {}, cwd: '/work' });
}

describe('toArgv', () => {
  it('always carries the response budget, so the default is explicit', () => {
    expect(toArgv(BASE)).toEqual(['--max-response-tokens', '6000']);
  });

  it('emits boolean flags only when set', () => {
    expect(toArgv({ ...BASE, 'allow-write': true, telemetry: true })).toEqual([
      '--max-response-tokens',
      '6000',
      '--allow-write',
      '--telemetry',
    ]);
  });

  it('emits value flags only when provided', () => {
    expect(toArgv({ ...BASE, 'target-org': 'uat', 'api-version': '62.0' })).toEqual([
      '--max-response-tokens',
      '6000',
      '--target-org',
      'uat',
      '--api-version',
      '62.0',
    ]);
  });

  it('omits an undefined optional flag rather than emitting an empty value', () => {
    expect(toArgv({ ...BASE, 'target-org': undefined })).not.toContain('--target-org');
  });
});

describe('both front doors agree', () => {
  it('produces the same config as the equivalent npx invocation', () => {
    const viaPlugin = configFrom({
      ...BASE,
      'allow-write': true,
      'target-org': 'uat',
      'max-response-tokens': 12_000,
    });
    const viaNpx = parseConfig({
      argv: ['--allow-write', '--target-org', 'uat', '--max-response-tokens', '12000'],
      env: {},
      cwd: '/work',
    });

    expect(viaPlugin).toEqual(viaNpx);
  });

  it('inherits the same safety ceiling', () => {
    expect(configFrom(BASE).maxTier).toBe(SafetyTier.Read);
    expect(configFrom({ ...BASE, 'allow-write': true }).maxTier).toBe(SafetyTier.SideEffecting);
  });

  it('inherits the same refusal of --allow-production-write on its own', () => {
    expect(() => configFrom({ ...BASE, 'allow-production-write': true })).toThrow(
      /no effect without --allow-write/,
    );
  });

  it('inherits the same telemetry defaults (Q4)', () => {
    const config = configFrom(BASE);

    expect(config.telemetry.enabled).toBe(false);
    expect(config.telemetry.endpoint).toBeNull();
  });

  it('inherits the same project-dir confinement (Q5)', () => {
    const config = configFrom({ ...BASE, 'project-dir': 'force-app' });

    expect(config.projectDir).toBe(
      parseConfig({ argv: ['--project-dir', 'force-app'], env: {}, cwd: '/work' }).projectDir,
    );
  });
});
