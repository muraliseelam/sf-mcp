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

/** Every flag at the default oclif hands the command. */
const BASE = {
  'allow-write': false,
  'allow-mutating': false,
  'allow-production-write': false,
  'max-response-tokens': 6_000,
  telemetry: false,
  'telemetry-print': false,
  http: false,
  port: 3_000,
  host: '127.0.0.1',
  'allow-remote': false,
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

  it('reaches the mutating ceiling only when both write flags are present', () => {
    expect(configFrom({ ...BASE, 'allow-write': true, 'allow-mutating': true }).maxTier).toBe(
      SafetyTier.Mutating,
    );
    expect(configFrom({ ...BASE, 'allow-write': true }).maxTier).toBe(SafetyTier.SideEffecting);
  });

  it('inherits the same refusal of --allow-mutating on its own', () => {
    expect(() => configFrom({ ...BASE, 'allow-mutating': true })).toThrow(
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

describe('toArgv: HTTP flags', () => {
  it('emits no transport flags at all for the default stdio run', () => {
    // oclif always supplies `--port` and `--host` defaults. Forwarding them
    // without `--http` would make parseConfig's loopback check reason about a
    // server that binds nothing.
    expect(toArgv(BASE)).not.toContain('--port');
    expect(toArgv(BASE)).not.toContain('--host');
    expect(toArgv(BASE)).not.toContain('--http');
  });

  it('emits the port and host alongside --http', () => {
    expect(toArgv({ ...BASE, http: true, port: 8_080 })).toEqual([
      '--max-response-tokens',
      '6000',
      '--http',
      '--port',
      '8080',
      '--host',
      '127.0.0.1',
    ]);
  });

  it('round-trips an HTTP run through the same parser the npx entry uses', () => {
    const config = configFrom({ ...BASE, http: true, port: 8_080 });

    expect(config.transport).toMatchObject({
      kind: 'http',
      port: 8_080,
      host: '127.0.0.1',
      allowRemote: false,
    });
  });

  it('refuses a non-loopback host without --allow-remote, exactly as npx does', () => {
    expect(() => configFrom({ ...BASE, http: true, host: '0.0.0.0' })).toThrow(
      /Refusing to bind 0\.0\.0\.0/,
    );
  });

  it('permits a non-loopback host once --allow-remote is explicit', () => {
    const config = configFrom({ ...BASE, http: true, host: '0.0.0.0', 'allow-remote': true });

    expect(config.transport).toMatchObject({ host: '0.0.0.0', allowRemote: true });
  });

  it('carries --allow-remote even without --http, so the refusal reads the same', () => {
    expect(toArgv({ ...BASE, 'allow-remote': true })).toContain('--allow-remote');
  });
});
