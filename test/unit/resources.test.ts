/**
 * The three v1 resources. DESIGN.md §10.
 *
 * Resources are read without a tool call, which is exactly why they are tested
 * as hard as tools: nothing in the model's turn budget pushes back on a resource
 * that returns 5,000 classes, so the bound has to come from here.
 */

import { describe, expect, it } from 'vitest';

import { estimateTokens } from '../../src/context/budget.js';
import { buildResources, RESOURCE_BUDGET_SHARE } from '../../src/server/resources.js';
import { createToolCaches, type ToolContext } from '../../src/tools/runtime.js';
import { parseConfig } from '../../src/config.js';
import { EXHAUSTED_LIMITS } from '../fixtures/orgFixtures.js';
import { fakeOrgProvider, type FakeOrgProviderOptions } from '../fixtures/fakeOrgProvider.js';
import { FROZEN_NOW } from '../fixtures/harness.js';

const CLASS_COVERAGE_SOQL =
  'SELECT ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered FROM ApexCodeCoverageAggregate';
const ORG_WIDE_COVERAGE_SOQL = 'SELECT PercentCovered FROM ApexOrgWideCoverage';

function resources(options: FakeOrgProviderOptions & { argv?: string[] } = {}) {
  const { argv = [], ...providerOptions } = options;
  const provider = fakeOrgProvider(providerOptions);
  const config = parseConfig({ argv, env: {}, cwd: '/work' });
  const ctx: ToolContext = {
    orgProvider: provider,
    config,
    telemetry: {
      record: () => undefined,
      flush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    },
    identity: { installId: 'test-install', version: '0.1.0', nodeMajor: 22, platform: 'linux' },
    caches: createToolCaches(() => FROZEN_NOW),
    now: () => FROZEN_NOW,
    // Resources never poll, so this is here to satisfy the context and would be
    // a bug if it were ever called.
    sleep: () => Promise.reject(new Error('a resource must not sleep')),
  };
  const built = buildResources(ctx);
  const byUri = new Map(built.map((resource) => [resource.uri, resource]));

  return {
    provider,
    config,
    all: built,
    read: async (uri: string): Promise<Record<string, unknown>> => {
      const resource = byUri.get(uri);
      if (resource === undefined) throw new Error(`No resource at ${uri}`);
      const text = await resource.read(undefined);
      // The bound is asserted on the serialized body — the same thing the client
      // receives — rather than on the item list the writer kept.
      expect(estimateTokens(text)).toBeLessThanOrEqual(
        Math.ceil(config.maxResponseTokens * RESOURCE_BUDGET_SHARE) + 64,
      );
      return JSON.parse(text) as Record<string, unknown>;
    },
  };
}

describe('org://limits', () => {
  it('names the nearly exhausted limits', async () => {
    const r = resources({ limitsResponse: EXHAUSTED_LIMITS });

    const body = await r.read('org://limits');

    expect(body['nearlyExhausted']).toEqual(['DailyApiRequests']);
  });

  it('shares the cache with org_limits, so reading it twice costs one call', async () => {
    const r = resources({ limitsResponse: EXHAUSTED_LIMITS });

    await r.read('org://limits');
    await r.read('org://limits');

    expect(r.provider.apiCalls.limits).toBe(1);
  });

  it('explains a failure in the body instead of throwing a stack trace at the client', async () => {
    const r = resources({ failures: { limits: new Error('connection refused') } });

    const resource = r.all.find((entry) => entry.uri === 'org://limits');
    const text = await (async () => {
      try {
        return await resource!.read(undefined);
      } catch (cause) {
        return `THREW: ${String(cause)}`;
      }
    })();

    expect(text).not.toContain('THREW:');
  });
});

describe('org://deploy-history', () => {
  it('marks a validation-only deploy so it is not read as a release', async () => {
    const r = resources({
      queryResponses: {
        [deployHistorySoql()]: {
          done: true,
          totalSize: 1,
          records: [
            {
              Id: '0Af000000000001AAA',
              Status: 'Succeeded',
              CheckOnly: true,
              NumberComponentErrors: 0,
            },
          ],
        },
      },
    });

    const body = await r.read('org://deploy-history');
    const deploys = body['deploys'] as { validationOnly: boolean }[];

    expect(deploys[0]?.validationOnly).toBe(true);
  });

  it('survives a history of rows with no ids', async () => {
    const r = resources({
      queryResponses: {
        [deployHistorySoql()]: { done: true, totalSize: 2, records: [{}, { Status: 'Failed' }] },
      },
    });

    const body = await r.read('org://deploy-history');
    const deploys = body['deploys'] as { deployId: string }[];

    expect(deploys.map((deploy) => deploy.deployId)).toEqual(['unknown', 'unknown']);
  });
});

describe('org://coverage', () => {
  it('bounds a 5,000-class org and keeps the worst-covered classes', async () => {
    const records = Array.from({ length: 5_000 }, (_, index) => ({
      ApexClassOrTrigger: { Name: `Class_${String(index).padStart(5, '0')}` },
      NumLinesCovered: index,
      NumLinesUncovered: 5_000 - index,
    }));
    const r = resources({
      argv: ['--max-response-tokens', '5000'],
      queryResponses: {
        [ORG_WIDE_COVERAGE_SOQL]: { done: true, totalSize: 1, records: [{ PercentCovered: 71 }] },
        [CLASS_COVERAGE_SOQL]: { done: true, totalSize: records.length, records },
      },
    });

    const body = await r.read('org://coverage');
    const classes = body['classes'] as { name: string }[];

    expect(body['classCount']).toBe(5_000);
    expect(classes.length).toBeLessThan(5_000);
    expect(classes.length).toBeGreaterThan(0);
    // Worst-first: the class with the least coverage survives truncation, which
    // is the whole reason the order is not alphabetical.
    expect(classes[0]?.name).toBe('Class_00000');
    expect(body['withheld']).toBe(5_000 - classes.length);
    expect(String(body['note'])).toContain('withheld');
  });

  it('survives coverage rows with no class name and no line counts', async () => {
    const r = resources({
      queryResponses: {
        [ORG_WIDE_COVERAGE_SOQL]: { done: true, totalSize: 0, records: [] },
        [CLASS_COVERAGE_SOQL]: {
          done: true,
          totalSize: 3,
          records: [null, {}, { ApexClassOrTrigger: null, NumLinesCovered: 'lots' }] as unknown[],
        },
      },
    });

    const body = await r.read('org://coverage');

    // No org-wide row is a null percentage, not a crash and not a fabricated 0.
    expect(body['orgWidePercent']).toBeNull();
    expect(Array.isArray(body['classes'])).toBe(true);
  });
});

function deployHistorySoql(): string {
  return 'SELECT Id, Status, StartDate, CompletedDate, CreatedBy.Name, NumberComponentErrors, NumberTestErrors, CheckOnly FROM DeployRequest ORDER BY CreatedDate DESC LIMIT 20';
}
