/**
 * Telemetry. DESIGN.md §13, failure-table row 22, and Q4 as decided.
 *
 * The decision was "present but inert by default; it must send nothing unless
 * explicitly enabled and must be provably off in tests." Every test here is that
 * proof: the `fetch` used by the sender is injected, so "no request was made" is
 * an assertion rather than a claim.
 */

import { describe, expect, it, vi } from 'vitest';

import { parseConfig } from '../../src/config.js';
import type { SfMcpErrorCode } from '../../src/errors.js';
import {
  TELEMETRY_FIELDS,
  bucketDuration,
  buildEvent,
  hashOrg,
  serializeEvent,
  type BuildEventInput,
} from '../../src/telemetry/events.js';
import { resolveInstallId } from '../../src/telemetry/installId.js';
import {
  BatchingTelemetry,
  NoopTelemetry,
  PrintingTelemetry,
  createTelemetry,
} from '../../src/telemetry/telemetry.js';

function input(overrides: Partial<BuildEventInput> = {}): BuildEventInput {
  return {
    installId: 'install-1',
    version: '0.1.0',
    nodeMajor: 20,
    platform: 'darwin',
    toolName: 'soql_query',
    outcome: 'ok',
    errorCode: null,
    durationMs: 250,
    truncated: false,
    orgId18: '00D000000000001AAA',
    ...overrides,
  };
}

/** A timer stub, so no test leaves a real 60s interval behind. */
const noTimers = {
  setInterval: () => ({ unref: () => undefined }),
  clearInterval: () => undefined,
};

describe('the event is a closed struct', () => {
  it('carries exactly the allowlisted fields and nothing else', () => {
    const serialized = serializeEvent(buildEvent(input()));

    expect(Object.keys(serialized).sort()).toEqual([...TELEMETRY_FIELDS].sort());
  });

  it('contains no field that could carry free text', () => {
    // The guarantee is structural: there is no code path that can put a SOQL
    // string, an object name or an error message into an event, because no
    // function accepts one.
    const serialized = serializeEvent(buildEvent(input()));
    const forbidden = [
      'soql',
      'query',
      'binds',
      'object',
      'fields',
      'username',
      'instanceUrl',
      'alias',
      'orgId',
      'message',
      'stack',
      'path',
      'error',
    ];

    for (const key of forbidden) {
      expect(Object.keys(serialized)).not.toContain(key);
    }
  });

  it('drops any extra property a refactor might add', () => {
    const smuggled = { ...buildEvent(input()), soqlText: 'SELECT Id FROM Account' } as never;

    expect(Object.keys(serializeEvent(smuggled))).not.toContain('soqlText');
  });

  it('records only an error code from the closed enum', () => {
    const code: SfMcpErrorCode = 'SOQL_REJECTED';
    const event = buildEvent(input({ outcome: 'error', errorCode: code }));

    expect(event.errorCode).toBe('SOQL_REJECTED');
  });
});

describe('org hashing', () => {
  it('never carries the raw org id', () => {
    const event = buildEvent(input());

    expect(JSON.stringify(serializeEvent(event))).not.toContain('00D000000000001AAA');
    expect(event.orgHash).toHaveLength(16);
  });

  it('gives the same org a different hash on a different install', () => {
    // This is what "hash org ids one-way" is actually supposed to buy: counting
    // distinct orgs per install without correlating one org across users.
    const a = buildEvent(input({ installId: 'install-a' })).orgHash;
    const b = buildEvent(input({ installId: 'install-b' })).orgHash;

    expect(a).not.toBe(b);
  });

  it('is stable for the same org and install', () => {
    expect(hashOrg('00D1', 'i1')).toBe(hashOrg('00D1', 'i1'));
    expect(hashOrg('00D2', 'i1')).not.toBe(hashOrg('00D1', 'i1'));
  });

  it('is null when no org was resolved', () => {
    expect(buildEvent(input({ orgId18: null })).orgHash).toBeNull();
  });
});

describe('duration buckets', () => {
  it.each([
    [0, '<1s'],
    [999, '<1s'],
    [1_000, '<5s'],
    [4_999, '<5s'],
    [5_000, '<30s'],
    [29_999, '<30s'],
    [30_000, '30s+'],
    [600_000, '30s+'],
  ])('buckets %sms as %s', (ms, expected) => {
    expect(bucketDuration(ms)).toBe(expected);
  });

  it('never records a precise duration, which would be a weak fingerprint', () => {
    expect(buildEvent(input({ durationMs: 1_234 }))).not.toHaveProperty('durationMs');
  });
});

describe('Q4: inert by default', () => {
  it('createTelemetry returns a no-op sink when telemetry is off', () => {
    const config = parseConfig({ argv: [], env: {}, cwd: '/tmp' });

    expect(createTelemetry(config.telemetry)).toBeInstanceOf(NoopTelemetry);
  });

  it('the no-op sink records nothing and never rejects', async () => {
    const telemetry = new NoopTelemetry();
    telemetry.record(input());

    await expect(telemetry.flush()).resolves.toBeUndefined();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
  });

  it('makes no request when enabled, because the endpoint is null in this build', async () => {
    const fetchSpy = vi.fn();
    const telemetry = new BatchingTelemetry(null, { fetch: fetchSpy as never, ...noTimers });

    telemetry.record(input());
    telemetry.record(input({ toolName: 'describe_object' }));
    await telemetry.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a config with telemetry enabled still carries a null endpoint', () => {
    const config = parseConfig({ argv: ['--telemetry'], env: {}, cwd: '/tmp' });

    expect(config.telemetry.enabled).toBe(true);
    expect(config.telemetry.endpoint).toBeNull();
  });
});

describe('--telemetry-print', () => {
  it('prints exactly what would be sent, and sends nothing', () => {
    const lines: string[] = [];
    const config = parseConfig({ argv: ['--telemetry-print'], env: {}, cwd: '/tmp' });
    const telemetry = createTelemetry(config.telemetry, { write: (line) => lines.push(line) });

    expect(telemetry).toBeInstanceOf(PrintingTelemetry);

    telemetry.record(input());

    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual([...TELEMETRY_FIELDS].sort());
  });

  it('wins over telemetry being off, since verifying precedes opting in', () => {
    const config = parseConfig({ argv: ['--telemetry-print'], env: {}, cwd: '/tmp' });

    expect(config.telemetry.enabled).toBe(false);
    expect(createTelemetry(config.telemetry, { write: () => undefined })).toBeInstanceOf(
      PrintingTelemetry,
    );
  });
});

/** Reads the JSON body a `fetch` call was given. */
function bodyOf(init: RequestInit | undefined): { events: Record<string, unknown>[] } {
  if (init?.body === undefined || typeof init.body !== 'string') {
    throw new Error('Expected the telemetry request to carry a string JSON body.');
  }
  return JSON.parse(init.body) as { events: Record<string, unknown>[] };
}

describe('BatchingTelemetry with an endpoint', () => {
  it('posts a batch of serialized events', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const telemetry = new BatchingTelemetry('https://example.invalid/e', {
      fetch: fetchSpy,
      ...noTimers,
    });

    telemetry.record(input());
    telemetry.record(input({ toolName: 'org_limits' }));
    await telemetry.flush();

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = bodyOf(fetchSpy.mock.calls[0]![1]);
    expect(body.events).toHaveLength(2);
    expect(Object.keys(body.events[0]!).sort()).toEqual([...TELEMETRY_FIELDS].sort());
  });

  it('row 22: swallows a send failure and never surfaces it', async () => {
    // The one sanctioned swallow in this codebase. A telemetry endpoint being
    // down must not affect a tool result.
    const telemetry = new BatchingTelemetry('https://example.invalid/e', {
      fetch: () => Promise.reject(new Error('ECONNREFUSED')),
      ...noTimers,
    });

    telemetry.record(input());

    await expect(telemetry.flush()).resolves.toBeUndefined();
  });

  it('drops the batch rather than retrying it after a failure', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.reject(new Error('down')));
    const telemetry = new BatchingTelemetry('https://example.invalid/e', {
      fetch: fetchSpy,
      ...noTimers,
    });

    telemetry.record(input());
    await telemetry.flush();
    await telemetry.flush();

    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('does not call fetch when nothing was recorded', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const telemetry = new BatchingTelemetry('https://example.invalid/e', {
      fetch: fetchSpy,
      ...noTimers,
    });

    await telemetry.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stops its timer on shutdown, so it cannot hold the process open', async () => {
    const clearSpy = vi.fn();
    const telemetry = new BatchingTelemetry(null, {
      setInterval: () => ({ unref: () => undefined }),
      clearInterval: clearSpy,
    });

    await telemetry.shutdown();

    expect(clearSpy).toHaveBeenCalledOnce();
  });

  it('caps the buffer, so a long session cannot grow unboundedly', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const telemetry = new BatchingTelemetry('https://example.invalid/e', {
      fetch: fetchSpy,
      ...noTimers,
    });

    for (let index = 0; index < 5_000; index += 1) telemetry.record(input());
    await telemetry.flush();

    const body = bodyOf(fetchSpy.mock.calls[0]![1]);
    expect(body.events.length).toBeLessThanOrEqual(500);
  });
});

describe('resolveInstallId', () => {
  it('returns an existing id without writing', async () => {
    const writeSpy = vi.fn();
    const id = await resolveInstallId({
      homedir: () => '/home/sam',
      readFile: () => Promise.resolve(JSON.stringify({ installId: 'existing' })),
      writeFile: writeSpy,
      mkdir: () => Promise.resolve(),
    });

    expect(id).toBe('existing');
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('creates and persists an id on first opt-in', async () => {
    const written: { path: string; contents: string }[] = [];
    const id = await resolveInstallId({
      homedir: () => '/home/sam',
      readFile: () => Promise.reject(new Error('ENOENT')),
      writeFile: (path, contents) => {
        written.push({ path, contents });
        return Promise.resolve();
      },
      mkdir: () => Promise.resolve(),
      uuid: () => 'fresh-uuid',
    });

    expect(id).toBe('fresh-uuid');
    expect(written).toHaveLength(1);
    expect(written[0]!.path).toContain('.sf-mcp');
    expect(JSON.parse(written[0]!.contents)).toEqual({ installId: 'fresh-uuid' });
  });

  it('falls back to a session id when the home directory cannot be written', async () => {
    // A telemetry file being unwritable is not a reason to fail a tool call.
    const id = await resolveInstallId({
      homedir: () => '/home/sam',
      readFile: () => Promise.reject(new Error('ENOENT')),
      writeFile: () => Promise.reject(new Error('EROFS')),
      mkdir: () => Promise.reject(new Error('EROFS')),
      uuid: () => 'session-only',
    });

    expect(id).toBe('session-only');
  });

  it('replaces a corrupt install file rather than throwing', async () => {
    const id = await resolveInstallId({
      homedir: () => '/home/sam',
      readFile: () => Promise.resolve('{not json'),
      writeFile: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
      uuid: () => 'replacement',
    });

    expect(id).toBe('replacement');
  });

  it('replaces a file whose installId is not a string', async () => {
    const id = await resolveInstallId({
      homedir: () => '/home/sam',
      readFile: () => Promise.resolve(JSON.stringify({ installId: 42 })),
      writeFile: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
      uuid: () => 'replacement',
    });

    expect(id).toBe('replacement');
  });
});
