import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_RESPONSE_TOKENS,
  MAX_MAX_RESPONSE_TOKENS,
  MIN_MAX_RESPONSE_TOKENS,
  parseConfig,
} from '../../src/config.js';
import { SafetyTier } from '../../src/safety/tiers.js';

function parse(argv: string[], env: Record<string, string | undefined> = {}) {
  return parseConfig({ argv, env, cwd: '/work/project' });
}

describe('defaults', () => {
  it('is read-only, stdio, and non-production-writable with no flags', () => {
    const config = parse([]);

    expect(config.maxTier).toBe(SafetyTier.Read);
    expect(config.allowProductionWrite).toBe(false);
    expect(config.transport.kind).toBe('stdio');
    expect(config.transport.host).toBe(DEFAULT_HTTP_HOST);
    expect(config.transport.port).toBe(DEFAULT_HTTP_PORT);
    expect(config.maxResponseTokens).toBe(DEFAULT_MAX_RESPONSE_TOKENS);
    expect(config.targetOrg).toBeUndefined();
  });

  it('is frozen, so nothing downstream can quietly widen the safety ceiling', () => {
    const config = parse([]);

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.transport)).toBe(true);
    expect(Object.isFrozen(config.telemetry)).toBe(true);
  });
});

describe('safety flags (Q1)', () => {
  it('--allow-write raises the ceiling to side-effecting, and no further', () => {
    // The production flag widens *where* a write may go, not *what* may be
    // written: it never raises the tier on its own.
    expect(parse(['--allow-write']).maxTier).toBe(SafetyTier.SideEffecting);
    expect(parse(['--allow-write', '--allow-production-write']).maxTier).toBe(
      SafetyTier.SideEffecting,
    );
  });

  it('--allow-mutating raises the ceiling to mutating, but only alongside --allow-write', () => {
    expect(parse(['--allow-write', '--allow-mutating']).maxTier).toBe(SafetyTier.Mutating);
    expect(parse(['--allow-mutating', '--allow-write']).maxTier).toBe(SafetyTier.Mutating);
  });

  it('refuses --allow-mutating on its own, rather than starting with no mutating tool', () => {
    expect(() => parse(['--allow-mutating'])).toThrow(ConfigError);
    expect(() => parse(['--allow-mutating'])).toThrow(/no effect without --allow-write/);
  });

  it('refuses --allow-production-write on its own, rather than silently doing nothing', () => {
    expect(() => parse(['--allow-production-write'])).toThrow(ConfigError);
    expect(() => parse(['--allow-production-write'])).toThrow(/no effect without --allow-write/);
  });

  it('carries allowProductionWrite through when both flags are present', () => {
    expect(parse(['--allow-write', '--allow-production-write']).allowProductionWrite).toBe(true);
  });
});

describe('response budget', () => {
  it('accepts the documented range at both ends', () => {
    expect(
      parse(['--max-response-tokens', String(MIN_MAX_RESPONSE_TOKENS)]).maxResponseTokens,
    ).toBe(MIN_MAX_RESPONSE_TOKENS);
    expect(
      parse(['--max-response-tokens', String(MAX_MAX_RESPONSE_TOKENS)]).maxResponseTokens,
    ).toBe(MAX_MAX_RESPONSE_TOKENS);
  });

  it.each([
    ['below the floor', String(MIN_MAX_RESPONSE_TOKENS - 1)],
    ['above the ceiling', String(MAX_MAX_RESPONSE_TOKENS + 1)],
  ])('rejects a budget %s', (_label, value) => {
    expect(() => parse(['--max-response-tokens', value])).toThrow(/must be between 1000 and 50000/);
  });

  it('rejects a value that is only partly numeric, rather than truncating it', () => {
    // `parseInt` would read "3000abc" as 3000; that silent acceptance is exactly
    // the kind of guess this refuses to make.
    expect(() => parse(['--max-response-tokens', '3000abc'])).toThrow(/whole number/);
  });
});

describe('transport binding', () => {
  it('binds loopback by default under --http', () => {
    const config = parse(['--http']);

    expect(config.transport.kind).toBe('http');
    expect(config.transport.host).toBe('127.0.0.1');
  });

  it.each(['127.0.0.1', 'localhost', '::1'])(
    'allows loopback host %s without --allow-remote',
    (host) => {
      expect(() => parse(['--http', '--host', host])).not.toThrow();
    },
  );

  it('refuses a non-loopback bind without --allow-remote, and says why', () => {
    expect(() => parse(['--http', '--host', '0.0.0.0'])).toThrow(ConfigError);
    expect(() => parse(['--http', '--host', '0.0.0.0'])).toThrow(
      /holds an authenticated Salesforce session/,
    );
  });

  it('allows a non-loopback bind once --allow-remote is explicit', () => {
    expect(parse(['--http', '--host', '0.0.0.0', '--allow-remote']).transport.host).toBe('0.0.0.0');
  });

  it('does not police the host when the transport is stdio', () => {
    // Nothing is listening, so there is nothing to expose.
    expect(() => parse(['--host', '0.0.0.0'])).not.toThrow();
  });

  it('accepts port 0, which asks the OS for a free port', () => {
    // The server prints the port it was given, so an ephemeral bind is usable
    // rather than merely legal.
    expect(parse(['--http', '--port', '0']).transport.port).toBe(0);
  });

  it('rejects a port outside the valid range', () => {
    expect(() => parse(['--http', '--port', '-1'])).toThrow(/0 or between 1 and 65535/);
    expect(() => parse(['--http', '--port', '70000'])).toThrow(/0 or between 1 and 65535/);
  });
});

describe('project directory (Q5)', () => {
  it('defaults to the working directory', () => {
    expect(parse([]).projectDir).toBe(resolvePath('/work/project'));
  });

  it('resolves a relative --project-dir against the working directory', () => {
    expect(parse(['--project-dir', 'force-app']).projectDir).toBe(
      resolvePath('/work/project/force-app'),
    );
  });

  it('keeps an absolute --project-dir', () => {
    expect(parse(['--project-dir', '/elsewhere/repo']).projectDir).toBe(
      resolvePath('/elsewhere/repo'),
    );
  });
});

describe('telemetry (Q4)', () => {
  it('is off by default, and the endpoint is null so it is inert by construction', () => {
    const config = parse([]);

    expect(config.telemetry.enabled).toBe(false);
    expect(config.telemetry.printOnly).toBe(false);
    expect(config.telemetry.endpoint).toBeNull();
  });

  it('turns on with --telemetry', () => {
    expect(parse(['--telemetry']).telemetry.enabled).toBe(true);
  });

  it('turns on with SF_MCP_TELEMETRY=1 and nothing else', () => {
    expect(parse([], { SF_MCP_TELEMETRY: '1' }).telemetry.enabled).toBe(true);
    expect(parse([], { SF_MCP_TELEMETRY: '0' }).telemetry.enabled).toBe(false);
    expect(parse([], { SF_MCP_TELEMETRY: 'true' }).telemetry.enabled).toBe(false);
  });

  it('stays off in CI even when explicitly asked for', () => {
    // A CI run is not a user, and counting it would make the numbers a lie as
    // well as an intrusion.
    expect(parse(['--telemetry'], { CI: 'true' }).telemetry.enabled).toBe(false);
    expect(parse([], { CI: '1', SF_MCP_TELEMETRY: '1' }).telemetry.enabled).toBe(false);
  });

  it('treats an empty CI variable as not-CI', () => {
    expect(parse(['--telemetry'], { CI: '' }).telemetry.enabled).toBe(true);
  });

  it('keeps the endpoint null even when enabled, so this build can send nothing', () => {
    expect(parse(['--telemetry']).telemetry.endpoint).toBeNull();
  });

  it('--telemetry-print is independent of being enabled', () => {
    const config = parse(['--telemetry-print']);

    expect(config.telemetry.printOnly).toBe(true);
    expect(config.telemetry.enabled).toBe(false);
  });
});

describe('flag parsing', () => {
  it('reads string flags', () => {
    const config = parse(['--target-org', 'uat', '--api-version', '62.0']);

    expect(config.targetOrg).toBe('uat');
    expect(config.apiVersion).toBe('62.0');
  });

  it('rejects an unknown flag rather than ignoring it', () => {
    expect(() => parse(['--allow-everything'])).toThrow(/Unknown flag "--allow-everything"/);
  });

  it('rejects a value flag with no value', () => {
    expect(() => parse(['--target-org'])).toThrow(/--target-org requires a value/);
  });

  it('rejects a value flag followed by another flag, rather than eating it', () => {
    expect(() => parse(['--target-org', '--allow-write'])).toThrow(/requires a value/);
  });

  it('carries a remediation on every startup failure', () => {
    try {
      parse(['--nope']);
      expect.unreachable('should have thrown');
    } catch (cause) {
      expect(cause).toBeInstanceOf(ConfigError);
      expect((cause as ConfigError).remediation.length).toBeGreaterThan(0);
    }
  });
});

/** Mirrors `path.resolve` so assertions hold on both Windows and POSIX. */
function resolvePath(value: string): string {
  return parseConfig({ argv: ['--project-dir', value], env: {}, cwd: '/work/project' }).projectDir;
}
