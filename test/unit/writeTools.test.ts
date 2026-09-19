/**
 * The two Tier 1 tools. DESIGN.md §8.1, §8.2, §9.2, §11 rows 12–14, 17–18.
 *
 * Four questions per tool, and they are the same four the Tier 0 suite asks plus
 * one:
 *
 *  - **Safety.** Is the tool genuinely absent without `--allow-write`, and does
 *    it refuse a production org, an exhausted API budget and a path outside the
 *    project *before* it starts anything? "Before" is asserted with the fake's
 *    write counters, not inferred.
 *  - **Budget.** A validation with 300 failures and a test run with 400 failing
 *    methods must both fit in the configured budget, say what they withheld, and
 *    name a way to get the rest that does not repeat the side effect.
 *  - **Hostility.** Orgs return nulls where rows are documented, statuses that
 *    are not in the enum, and counts that do not add up.
 *  - **No real timers.** Every poll below walks the real backoff curve on the
 *    harness's virtual clock, and the delay sequence is asserted.
 */

import { describe, expect, it } from 'vitest';

import { estimateTokensOfJson } from '../../src/context/budget.js';
import { SfMcpError } from '../../src/errors.js';
import { SafetyTier } from '../../src/safety/tiers.js';
import {
  MAX_TEST_CLASSES,
  buildEnqueueRequest,
  isTerminalStatus,
  testFailureQuery,
  testRunResultQuery,
  toTestFailure,
  toTestRunSummary,
} from '../../src/salesforce/apexTests.js';
import {
  DEFAULT_DEPLOY_TEST_LEVEL,
  describeValidation,
  normalizeNames,
  validationDeployOptions,
} from '../../src/salesforce/deployRequest.js';
import { apiHeadroom } from '../../src/salesforce/limits.js';
import { RATE_LIMIT_CODE } from '../../src/salesforce/polling.js';
import { planRegistration } from '../../src/server/registry.js';
import { assumedProductionIdentity, toOrgIdentity } from '../../src/salesforce/orgIdentity.js';
import {
  TIER_0_TOOL_NAMES,
  TIER_1_TOOL_NAMES,
  TIER_2_TOOL_NAMES,
  buildToolCatalog,
} from '../../src/tools/index.js';
import type { Envelope, TruncationNote } from '../../src/types.js';
import { SANDBOX_ROW } from '../fixtures/fakeOrgProvider.js';
import { harness, type HarnessOptions } from '../fixtures/harness.js';
import {
  EXHAUSTED_LIMITS,
  apexTestRunFixture,
  failedDeploy,
  hugeValidationFailure,
} from '../fixtures/orgFixtures.js';

const WRITE = ['--allow-write'];
const TIGHT = ['--allow-write', '--max-response-tokens', '5000'];
const DEPLOY_ID = '0Af000000000002AAA';
const TEST_RUN_ID = '707000000000001AAA';

const PRODUCTION = toOrgIdentity({ ...SANDBOX_ROW, IsSandbox: false });
/** §8.2's fail-closed identity: we could not tell, so it is production. */
const UNIDENTIFIABLE = assumedProductionIdentity('00D000000000009AAA');

function writeHarness(options: HarnessOptions = {}) {
  return harness({ argv: WRITE, ...options });
}

function assertActionableTruncation(note: TruncationNote | null): asserts note is TruncationNote {
  expect(note).not.toBeNull();
  const truncation = note as TruncationNote;
  expect(truncation.withheld === 'unknown' || truncation.withheld > 0).toBe(true);
  expect(truncation.hint.length).toBeGreaterThan(0);
}

/** The budget promise, asserted on the wire format rather than a counter. */
async function assertFitsBudget(
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ envelope: Envelope<unknown>; text: string }> {
  const result = await h.raw(name, args);
  const text = result.content[0]?.text ?? '';

  expect(result.isError).not.toBe(true);
  expect(estimateTokensOfJson(text)).toBeLessThanOrEqual(h.config.maxResponseTokens);

  return { envelope: JSON.parse(text) as Envelope<unknown>, text };
}

// --- Row 17: the tier gate, proven at the catalog ----------------------------

describe('row 17: Tier 1 tools are absent without --allow-write', () => {
  it('registers only the nine Tier 0 tools by default', () => {
    const h = harness();
    const plan = planRegistration(buildToolCatalog(h.ctx), h.config.maxTier);

    expect(plan.toRegister.map((tool) => tool.name)).toEqual([...TIER_0_TOOL_NAMES]);
    expect(plan.withheld.map((tool) => tool.name)).toEqual([
      ...TIER_1_TOOL_NAMES,
      ...TIER_2_TOOL_NAMES,
    ]);
  });

  it('registers both Tier 1 tools once the flag is passed, and still withholds Tier 2', () => {
    const h = writeHarness();
    const plan = planRegistration(buildToolCatalog(h.ctx), h.config.maxTier);

    expect(plan.toRegister.map((tool) => tool.name)).toEqual([
      ...TIER_0_TOOL_NAMES,
      ...TIER_1_TOOL_NAMES,
    ]);
    expect(plan.withheld.map((tool) => tool.name)).toEqual([...TIER_2_TOOL_NAMES]);
  });

  it('declares both at the side-effecting tier, not the read one', () => {
    const byName = new Map(buildToolCatalog(writeHarness().ctx).map((t) => [t.name, t.tier]));

    for (const name of TIER_1_TOOL_NAMES) {
      expect(byName.get(name)).toBe(SafetyTier.SideEffecting);
    }
    for (const name of TIER_0_TOOL_NAMES) {
      expect(byName.get(name)).toBe(SafetyTier.Read);
    }
  });

  it('refuses at the handler too, if a mis-registration ever got one through', () => {
    // The registry already filters, so this is a backstop. It is tested because
    // "unreachable" is a claim about registration, not about the tool.
    const readOnly = harness();
    const tool = buildToolCatalog(readOnly.ctx).find((t) => t.name === 'deploy_validate');

    expect(tool).toBeDefined();
    return expect(tool!.handler({ sourcePath: 'force-app' })).resolves.toMatchObject({
      isError: true,
    });
  });
});

// --- The validation-only guarantee -------------------------------------------

describe('deploy_validate cannot become a deploy', () => {
  it('builds checkOnly: true for every test level, with nothing that flips it', () => {
    for (const testLevel of ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'] as const) {
      const options = validationDeployOptions({ testLevel });

      expect(options.checkOnly).toBe(true);
      expect(options.rollbackOnError).toBe(true);
      expect(options.purgeOnDelete).toBe(false);
    }
    expect(
      validationDeployOptions({ testLevel: 'RunSpecifiedTests', runTests: ['AccountServiceTest'] })
        .checkOnly,
    ).toBe(true);
  });

  it('passes checkOnly: true to the org on every call the tool makes', async () => {
    const h = writeHarness({ deployId: DEPLOY_ID });
    await h.call('deploy_validate', { sourcePath: 'force-app' });
    await h.call('deploy_validate', { sourcePath: 'force-app', testLevel: 'RunLocalTests' });

    expect(h.provider.validations).toHaveLength(2);
    for (const validation of h.provider.validations) {
      expect(validation.options.checkOnly).toBe(true);
    }
  });

  it('says checkOnly in the payload, whatever the org claims', async () => {
    // A hostile org response reporting checkOnly:false must not make this server
    // report that it deployed something. The request is the authority.
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: {
        [DEPLOY_ID]: { id: DEPLOY_ID, done: true, success: true, checkOnly: false },
      },
    });

    const envelope = await h.call<{ checkOnly: boolean }>('deploy_validate', {
      sourcePath: 'force-app',
      wait: 30,
    });

    expect(envelope.data.checkOnly).toBe(true);
  });

  it('offers exactly four write members: two that enqueue, two that mutate', () => {
    const h = writeHarness();
    return h.ctx.writeProvider.getWriteConnection(undefined).then((write) => {
      // The whole surface, enumerated. A new member here is a deliberate act,
      // and this test is where it has to be argued for. The two mutating members
      // are reachable only from a tool built with `defineConfirmedTool`; see
      // `mutatingTools.test.ts`.
      expect(Object.keys(write).sort()).toEqual([
        'enqueueApexTests',
        'executeAnonymousApex',
        'runDml',
        'validateDeploy',
      ]);
    });
  });
});

describe('validationDeployOptions argument checks', () => {
  it('refuses RunSpecifiedTests with no classes named', () => {
    expect(() => validationDeployOptions({ testLevel: 'RunSpecifiedTests' })).toThrow(
      /needs runTests/,
    );
  });

  it('refuses classes named under a level that would ignore them', () => {
    // Salesforce silently runs every local test here, which is an hour of work
    // the caller did not ask for.
    expect(() =>
      validationDeployOptions({ testLevel: 'RunLocalTests', runTests: ['AccountServiceTest'] }),
    ).toThrow(/ignores them/);
  });

  it('refuses more specified tests than the documented ceiling', () => {
    const many = Array.from({ length: 101 }, (_, index) => `Test_${index}`);

    expect(() =>
      validationDeployOptions({ testLevel: 'RunSpecifiedTests', runTests: many }),
    ).toThrow(/above the limit/);
  });

  it('defaults to the cheap level', () => {
    expect(validationDeployOptions({}).testLevel).toBe(DEFAULT_DEPLOY_TEST_LEVEL);
  });

  it('normalises names without changing their order', () => {
    expect(normalizeNames([' B ', 'A', 'B', '', 'A'])).toEqual(['B', 'A']);
    expect(normalizeNames(undefined)).toEqual([]);
  });

  it('describes a validation as validation, never as a deploy', () => {
    const text = describeValidation({
      sourcePath: '/work/force-app',
      componentCount: 3,
      options: validationDeployOptions({}),
    });

    expect(text).toMatch(/^Validate 3 component\(s\)/);
    expect(text).toContain('without deploying');
  });
});

// --- Q5: path confinement -----------------------------------------------------

describe('deploy_validate path confinement (Q5)', () => {
  it('refuses a path outside --project-dir, naming the directory', async () => {
    const h = writeHarness();

    const text = await h.callExpectingError('deploy_validate', {
      sourcePath: '../../etc/passwd',
    });

    expect(text).toContain('PATH_OUTSIDE_PROJECT');
    // Separator-agnostic: `--project-dir` resolves against the host platform,
    // so this is `C:\work` on Windows and `/work` elsewhere.
    expect(text.split('\\').join('/')).toContain('/work');
  });

  it('starts nothing when the path is refused', async () => {
    const h = writeHarness();
    await h.callExpectingError('deploy_validate', { sourcePath: '/elsewhere/force-app' });

    expect(h.provider.writes.validateDeploy).toBe(0);
  });

  it('resolves a relative path against the project directory', async () => {
    const h = writeHarness({ deployId: DEPLOY_ID });
    const envelope = await h.call<{ sourcePath: string }>('deploy_validate', {
      sourcePath: 'force-app/main/default',
    });

    expect(envelope.data.sourcePath.replace(/\\/g, '/')).toContain('/work/force-app/main/default');
  });
});

// --- Rows 12 and 18: the gates ------------------------------------------------

describe('row 18: production write gate', () => {
  it('refuses a production org and starts nothing', async () => {
    const h = writeHarness({ identity: PRODUCTION });

    const text = await h.callExpectingError('deploy_validate', { sourcePath: 'force-app' });

    expect(text).toContain('PRODUCTION_WRITE_NOT_ALLOWED');
    expect(h.provider.writes.validateDeploy).toBe(0);
  });

  it('refuses an org it could not identify, with a different explanation', async () => {
    const h = writeHarness({ identity: UNIDENTIFIABLE });

    const text = await h.callExpectingError('run_apex_tests', { classNames: ['AccountTest'] });

    expect(text).toContain('could not be identified, so it is treated as production');
    expect(h.provider.writes.enqueueApexTests).toBe(0);
  });

  it('allows production once --allow-production-write is explicit', async () => {
    const h = harness({
      argv: ['--allow-write', '--allow-production-write'],
      identity: PRODUCTION,
      deployId: DEPLOY_ID,
    });

    await h.call('deploy_validate', { sourcePath: 'force-app' });

    expect(h.provider.writes.validateDeploy).toBe(1);
  });
});

describe('row 12: API budget gate', () => {
  it('refuses a Tier 1 call at 98% consumed, with the figures, and starts nothing', async () => {
    const h = writeHarness({
      limitsResponse: { DailyApiRequests: { Max: 15_000, Remaining: 300 } },
    });

    const text = await h.callExpectingError('deploy_validate', { sourcePath: 'force-app' });

    expect(text).toContain('API_LIMIT_EXHAUSTED');
    expect(text).toContain('14700 of its 15000 daily API requests');
    expect(h.provider.writes.validateDeploy).toBe(0);
  });

  it('allows the call with headroom, and reports the remaining budget in meta', async () => {
    const h = writeHarness({ deployId: DEPLOY_ID });

    const envelope = await h.call('deploy_validate', { sourcePath: 'force-app' });

    expect(envelope.meta.limitsRemaining).toEqual({ apiRequests: { used: 1_000, max: 15_000 } });
  });

  it('proceeds when /limits is unreadable, and says so rather than pretending', async () => {
    // Refusing here would make the write tools unusable for a restricted
    // integration user, which is exactly the user an admin gives an agent.
    const h = writeHarness({
      deployId: DEPLOY_ID,
      failures: { limits: new Error('INSUFFICIENT_ACCESS_OR_READONLY') },
    });

    const envelope = await h.call<{ apiBudgetUnknown?: string }>('deploy_validate', {
      sourcePath: 'force-app',
    });

    expect(h.provider.writes.validateDeploy).toBe(1);
    expect(envelope.data.apiBudgetUnknown).toContain('INSUFFICIENT_ACCESS_OR_READONLY');
    expect(envelope.meta.limitsRemaining).toBeUndefined();
  });

  it('reads the daily budget out of a limits payload, and null when it is absent', () => {
    expect(apiHeadroom(EXHAUSTED_LIMITS)).toMatchObject({ exhausted: true, remaining: 300 });
    expect(apiHeadroom({ DataStorageMB: { Max: 10, Remaining: 5 } })).toBeNull();
    expect(apiHeadroom(undefined)).toBeNull();
    expect(apiHeadroom({ DailyApiRequests: { Max: 0, Remaining: 0 } })).toBeNull();
  });
});

// --- Polling, on a virtual clock ---------------------------------------------

describe('deploy_validate polling', () => {
  it('does not poll at all by default, and names the cheaper next call', async () => {
    const h = writeHarness({ deployId: DEPLOY_ID });

    const envelope = await h.call<{ deployId: string; done: boolean; nextStep: string }>(
      'deploy_validate',
      { sourcePath: 'force-app' },
    );

    expect(envelope.data.deployId).toBe(DEPLOY_ID);
    expect(envelope.data.done).toBe(false);
    expect(envelope.data.nextStep).toContain('get_deploy_status');
    expect(envelope.meta.apiCalls).toBe(1);
    expect(h.clock.delays).toEqual([]);
  });

  it('walks the documented backoff curve and returns the finished result', async () => {
    let polls = 0;
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: {
        // A getter rather than a value: the fake replays whatever this returns,
        // so the status can change between polls without a real timer.
        get [DEPLOY_ID]() {
          polls += 1;
          return polls < 3
            ? { id: DEPLOY_ID, status: 'InProgress', done: false }
            : { id: DEPLOY_ID, status: 'Succeeded', done: true, success: true };
        },
      },
    });

    const envelope = await h.call<{ done: boolean; success: boolean; nextStep: string }>(
      'deploy_validate',
      { sourcePath: 'force-app', wait: 60 },
    );

    expect(h.clock.delays).toEqual([1_000, 2_000, 4_000]);
    expect(envelope.data.done).toBe(true);
    expect(envelope.data.success).toBe(true);
    expect(envelope.data.nextStep).toContain('passed');
    // One enqueue plus three polls.
    expect(envelope.meta.apiCalls).toBe(4);
  });

  it('row 14: running out of wait is a result, not an error', async () => {
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: { [DEPLOY_ID]: { id: DEPLOY_ID, status: 'InProgress', done: false } },
    });

    const result = await h.raw('deploy_validate', { sourcePath: 'force-app', wait: 10 });
    const envelope = JSON.parse(result.content[0]?.text ?? '') as Envelope<{
      done: boolean;
      nextStep: string;
    }>;

    expect(result.isError).not.toBe(true);
    expect(envelope.data.done).toBe(false);
    expect(envelope.data.nextStep).toContain('not a failure');
    expect(envelope.data.nextStep).toContain(DEPLOY_ID);
    // Ten seconds of wait, never a millisecond more.
    expect(h.clock.delays.reduce((sum, ms) => sum + ms, 0)).toBe(10_000);
  });

  it('clamps an absurd wait to the ceiling instead of refusing it', async () => {
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: { [DEPLOY_ID]: { id: DEPLOY_ID, status: 'InProgress', done: false } },
    });

    await h.call('deploy_validate', { sourcePath: 'force-app', wait: 100_000 });

    expect(h.clock.delays.reduce((sum, ms) => sum + ms, 0)).toBe(120_000);
  });

  it('reports progress while it waits, and never unboundedly', async () => {
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: { [DEPLOY_ID]: { id: DEPLOY_ID, status: 'InProgress', done: false } },
    });
    const seen: { progress: number; message?: string }[] = [];

    await h
      .tool('deploy_validate')
      .handler(
        { sourcePath: 'force-app', wait: 120 },
        { reportProgress: (update) => seen.push(update) },
      );

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThanOrEqual(8);
    expect(seen[0]?.message).toContain(DEPLOY_ID);
    // Monotonic, as the protocol requires.
    expect(seen.map((update) => update.progress)).toEqual(
      [...seen.keys()].map((index) => index + 1),
    );
  });
});

// --- Budget and hostility: deploy_validate -----------------------------------

describe('deploy_validate at hostile scale', () => {
  it('bounds a validation with 4,000 successes and 300 errors', async () => {
    const h = harness({
      argv: TIGHT,
      deployId: DEPLOY_ID,
      deployResponses: { [DEPLOY_ID]: hugeValidationFailure(DEPLOY_ID) },
    });

    const { envelope, text } = await assertFitsBudget(h, 'deploy_validate', {
      sourcePath: 'force-app',
      wait: 30,
    });
    const data = envelope.data as { failures: unknown[]; failureCount: number };

    expect(data.failureCount).toBe(300);
    expect(data.failures.length).toBeGreaterThan(0);
    expect(data.failures.length).toBeLessThan(300);
    // The 4,000 successes are a count, never a list.
    expect(text).not.toContain('Validated_0');
    assertActionableTruncation(envelope.meta.truncation);
  });

  it('points truncation at get_deploy_status, never at itself', async () => {
    const h = harness({
      argv: TIGHT,
      deployId: DEPLOY_ID,
      deployResponses: { [DEPLOY_ID]: hugeValidationFailure(DEPLOY_ID) },
    });

    const { envelope } = await assertFitsBudget(h, 'deploy_validate', {
      sourcePath: 'force-app',
      wait: 30,
    });
    const note = envelope.meta.truncation;

    // A cursor here would invite a second validation per page, each taking the
    // org-wide deploy lock.
    expect(note?.cursor).toBeNull();
    expect(note?.hint).toContain('get_deploy_status');
    expect(note?.hint).toContain('starts another validation');
  });

  it('survives an org that answers the status call with null', async () => {
    const h = writeHarness({ deployId: DEPLOY_ID });

    // The fake returns null for an unknown deploy id, which is what the org
    // does for a deploy it has forgotten.
    const result = await h.raw('deploy_validate', { sourcePath: 'force-app', wait: 5 });
    const envelope = JSON.parse(result.content[0]?.text ?? '') as Envelope<{
      status: string;
      failures: unknown[];
    }>;

    expect(result.isError).not.toBe(true);
    expect(envelope.data.status).toBe('Unknown');
    expect(envelope.data.failures).toEqual([]);
  });

  it('survives details that are the wrong shape entirely', async () => {
    const h = writeHarness({
      deployId: DEPLOY_ID,
      deployResponses: {
        [DEPLOY_ID]: {
          id: DEPLOY_ID,
          done: true,
          success: false,
          numberComponentErrors: 'three' as unknown as number,
          details: {
            componentFailures: [null, 42, { problem: '' }, { problem: 'real' }] as never,
            componentSuccesses: 'not an array' as never,
          },
        },
      },
    });

    const envelope = await h.call<{ failures: { problem: string }[]; componentErrors: number }>(
      'deploy_validate',
      { sourcePath: 'force-app', wait: 5 },
    );

    // The one usable failure survives; the junk is dropped rather than emitted
    // as an empty row that would waste budget saying nothing.
    expect(envelope.data.failures).toHaveLength(1);
    expect(envelope.data.failures[0]?.problem).toBe('real');
    expect(envelope.data.componentErrors).toBe(0);
  });

  it('row 13: a persistent rate limit becomes API_LIMIT_EXHAUSTED with figures', async () => {
    const h = writeHarness({
      writeFailures: {
        validateDeploy: () => Object.assign(new Error('too many'), { errorCode: RATE_LIMIT_CODE }),
      },
    });

    const text = await h.callExpectingError('deploy_validate', { sourcePath: 'force-app' });

    expect(text).toContain('API_LIMIT_EXHAUSTED');
    expect(text).toContain('REQUEST_LIMIT_EXCEEDED');
    expect(text).toContain('1000 of 15000 daily API requests used');
    // Four retries plus the first attempt.
    expect(h.provider.writes.validateDeploy).toBe(5);
    expect(h.clock.delays).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it('row 13: a rate limit that clears is retried and then succeeds', async () => {
    const h = writeHarness({
      deployId: DEPLOY_ID,
      writeFailures: {
        validateDeploy: (attempt) =>
          attempt <= 2 ? Object.assign(new Error('busy'), { errorCode: RATE_LIMIT_CODE }) : null,
      },
    });

    const envelope = await h.call<{ deployId: string }>('deploy_validate', {
      sourcePath: 'force-app',
    });

    expect(envelope.data.deployId).toBe(DEPLOY_ID);
    expect(h.clock.delays).toEqual([1_000, 2_000]);
  });

  it('does not retry an ordinary org error', async () => {
    const h = writeHarness({
      writeFailures: { validateDeploy: new Error('INVALID_CROSS_REFERENCE_KEY') },
    });

    const text = await h.callExpectingError('deploy_validate', { sourcePath: 'force-app' });

    expect(text).toContain('UPSTREAM_ERROR');
    expect(text).toContain('INVALID_CROSS_REFERENCE_KEY');
    expect(h.provider.writes.validateDeploy).toBe(1);
  });
});

// --- run_apex_tests -----------------------------------------------------------

describe('buildEnqueueRequest', () => {
  it('defaults to RunSpecifiedTests when classes are named', () => {
    expect(buildEnqueueRequest({ classNames: ['A', 'B'] })).toEqual({
      tests: [{ className: 'A' }, { className: 'B' }],
      testLevel: 'RunSpecifiedTests',
    });
  });

  // Finding 11. The Tooling API accepts both shapes, but only one of them answers:
  // measured on 2026-09-19 against a scratch org with no Apex, a class name that does
  // not exist was refused in 1.2 s as `tests: [{ className }]` and never answered at
  // all — still open at 150 s — as a comma-separated `classNames` string. A typo must
  // not hang the caller, so the comma-separated form must never come back.
  it('names classes as a tests array, never as a comma-separated classNames string', () => {
    const request = buildEnqueueRequest({ classNames: ['A', 'B'] });

    expect(request).not.toHaveProperty('classNames');
    expect(request.tests).toEqual([{ className: 'A' }, { className: 'B' }]);
  });

  it('defaults to RunLocalTests when nothing is named', () => {
    expect(buildEnqueueRequest({})).toEqual({ testLevel: 'RunLocalTests' });
  });

  it('refuses names under a level that would ignore them', () => {
    expect(() => buildEnqueueRequest({ classNames: ['A'], testLevel: 'RunLocalTests' })).toThrow(
      /ignores classNames/,
    );
  });

  it('refuses RunSpecifiedTests with nothing to run', () => {
    expect(() => buildEnqueueRequest({ testLevel: 'RunSpecifiedTests' })).toThrow(
      /needs classNames or suiteNames/,
    );
  });

  it('refuses more classes than the documented ceiling', () => {
    const many = Array.from({ length: MAX_TEST_CLASSES + 1 }, (_, index) => `Test_${index}`);

    expect(() => buildEnqueueRequest({ classNames: many })).toThrow(/above the limit/);
  });

  it('carries suites through as a comma-separated list', () => {
    expect(buildEnqueueRequest({ suiteNames: ['Nightly', 'Smoke'] })).toEqual({
      suiteNames: 'Nightly,Smoke',
      testLevel: 'RunSpecifiedTests',
    });
  });
});

describe('apex test result shaping', () => {
  it('recognises exactly the terminal statuses', () => {
    expect(['Completed', 'Failed', 'Aborted', 'Skipped'].map(isTerminalStatus)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(['Queued', 'Processing', 'Holding', 'Preparing'].map(isTerminalStatus)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it('never reports a negative pass count, whatever the counters say', () => {
    const summary = toTestRunSummary({ MethodsCompleted: 3, MethodsFailed: 9 }, TEST_RUN_ID);

    expect(summary.methodsPassed).toBe(0);
  });

  it('falls back rather than crashing on a hostile row', () => {
    expect(toTestRunSummary(null, TEST_RUN_ID)).toMatchObject({
      status: 'Unknown',
      done: false,
      methodsFailed: 0,
    });
    expect(toTestRunSummary({ MethodsFailed: 'lots' }, TEST_RUN_ID).methodsFailed).toBe(0);
  });

  it('drops the stack trace and keeps class, method and message', () => {
    const failure = toTestFailure({
      ApexClass: { Name: 'AccountServiceTest' },
      MethodName: 'testCreate',
      Outcome: 'Fail',
      Message: 'System.NullPointerException',
      StackTrace: 'Class.AccountServiceTest.testCreate: line 19',
    });

    expect(failure).toEqual({
      className: 'AccountServiceTest',
      methodName: 'testCreate',
      outcome: 'Fail',
      message: 'System.NullPointerException',
    });
  });

  it('still names a failure whose message the org left empty', () => {
    // A CompileFail with no message still tells a reader the class did not
    // compile, so it is emitted rather than dropped.
    const failure = toTestFailure({ Outcome: 'CompileFail', ApexClass: null });

    expect(failure.className).toBe('Unknown');
    expect(failure.message).toContain('CompileFail');
  });
});

describe('run_apex_tests', () => {
  it('enqueues and returns the id without polling by default', async () => {
    const h = writeHarness({ testRunId: TEST_RUN_ID });

    const envelope = await h.call<{ testRunId: string; enqueued: boolean; nextStep: string }>(
      'run_apex_tests',
      { classNames: ['AccountServiceTest'] },
    );

    expect(envelope.data.testRunId).toBe(TEST_RUN_ID);
    expect(envelope.data.enqueued).toBe(true);
    expect(envelope.data.nextStep).toContain('enqueues nothing');
    expect(h.provider.enqueuedTestRuns).toEqual([
      { tests: [{ className: 'AccountServiceTest' }], testLevel: 'RunSpecifiedTests' },
    ]);
    expect(h.clock.delays).toEqual([]);
  });

  it('reads an existing run without enqueueing anything', async () => {
    const fixture = apexTestRunFixture({ failureCount: 0, methodsEnqueued: 12 });
    const h = writeHarness({ queryResponses: fixture.responses });

    const envelope = await h.call<{ methodsPassed: number; nextStep: string; enqueued: boolean }>(
      'run_apex_tests',
      { testRunId: fixture.testRunId },
    );

    // The assertion this whole mode exists for.
    expect(h.provider.writes.enqueueApexTests).toBe(0);
    expect(envelope.data.enqueued).toBe(false);
    expect(envelope.data.methodsPassed).toBe(12);
    expect(envelope.data.nextStep).toContain('passed');
  });

  it('refuses a call that is both a new run and a lookup', async () => {
    const h = writeHarness();

    const text = await h.callExpectingError('run_apex_tests', {
      testRunId: TEST_RUN_ID,
      classNames: ['AccountServiceTest'],
    });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain('classNames');
    expect(h.provider.writes.enqueueApexTests).toBe(0);
  });

  it('refuses an id that is not a test run id, before touching the org', async () => {
    const h = writeHarness();

    const text = await h.callExpectingError('run_apex_tests', { testRunId: '0Af000000000001AAA' });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain('begin with 707');
  });

  it('reports an unknown run as NOT_FOUND naming the org, not as an empty result', async () => {
    const h = writeHarness();

    const text = await h.callExpectingError('run_apex_tests', { testRunId: '707999999999999AAA' });

    expect(text).toContain('NOT_FOUND');
    expect(text).toContain('"uat"');
  });

  it('treats a missing result row after an enqueue as "queued", not as missing', async () => {
    // Salesforce creates the ApexTestRunResult when the job starts, so an
    // immediate poll legitimately sees nothing. Reporting NOT_FOUND there would
    // be a lie about a run that is about to happen.
    const h = writeHarness({ testRunId: TEST_RUN_ID });

    const envelope = await h.call<{ status: string; testRunId: string }>('run_apex_tests', {
      classNames: ['AccountServiceTest'],
      wait: 5,
    });

    expect(envelope.data.status).toBe('Queued');
    expect(envelope.data.testRunId).toBe(TEST_RUN_ID);
  });

  it('spends no second call proving a passing run passed', async () => {
    const fixture = apexTestRunFixture({ failureCount: 0, methodsEnqueued: 40 });
    const h = writeHarness({ queryResponses: fixture.responses });

    const envelope = await h.call('run_apex_tests', { testRunId: fixture.testRunId });

    // One status query, and no failure query at all.
    expect(envelope.meta.apiCalls).toBe(1);
    expect(h.provider.queries).toEqual([testRunResultQuery(fixture.testRunId)]);
  });
});

describe('run_apex_tests at hostile scale', () => {
  const FIXTURE = apexTestRunFixture({
    failureCount: 400,
    methodsEnqueued: 2_000,
    messageBytes: 200,
  });

  it('bounds 400 failing methods and says what it withheld', async () => {
    const h = harness({ argv: TIGHT, queryResponses: FIXTURE.responses });

    const { envelope, text } = await assertFitsBudget(h, 'run_apex_tests', {
      testRunId: FIXTURE.testRunId,
    });
    const data = envelope.data as {
      failures: unknown[];
      failureCount: number;
      methodsPassed: number;
    };

    expect(data.failureCount).toBe(400);
    expect(data.failures.length).toBeGreaterThan(0);
    expect(data.failures.length).toBeLessThan(400);
    // The 1,600 passing methods are a count, never a list.
    expect(data.methodsPassed).toBe(1_600);
    expect(text).not.toContain('STACKFRAME');
    assertActionableTruncation(envelope.meta.truncation);
  });

  it('drops every stack trace, at any budget', async () => {
    const h = writeHarness({ queryResponses: FIXTURE.responses });

    const { text } = await assertFitsBudget(h, 'run_apex_tests', { testRunId: FIXTURE.testRunId });

    expect(text).not.toContain('STACKFRAME');
    expect(text).toContain('Assertion Failed');
  });

  it('pages the whole failure list exactly once through the cursor it issues', async () => {
    const h = harness({ argv: TIGHT, queryResponses: FIXTURE.responses });
    const seen: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 50; page += 1) {
      const envelope = await h.call<{ failures: { methodName: string }[] }>('run_apex_tests', {
        testRunId: FIXTURE.testRunId,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const failure of envelope.data.failures) seen.push(failure.methodName);

      const next = envelope.meta.truncation?.cursor ?? null;
      if (next === null) break;
      cursor = next;
    }

    expect(seen).toEqual([...FIXTURE.expectedMethods]);
    expect(new Set(seen).size).toBe(seen.length);
    // Never a side effect, however many pages were walked.
    expect(h.provider.writes.enqueueApexTests).toBe(0);
  });

  it('binds the cursor to the run, so page two needs only the testRunId', async () => {
    const h = harness({ argv: TIGHT, queryResponses: FIXTURE.responses });
    const first = await h.call('run_apex_tests', { testRunId: FIXTURE.testRunId });
    const cursor = first.meta.truncation?.cursor;

    expect(cursor).toBeTypeOf('string');
    // The hint has to tell the model exactly this, or the cursor is unusable.
    expect(first.meta.truncation?.hint).toContain('no class or suite names');

    const second = await h.call<{ failures: unknown[] }>('run_apex_tests', {
      testRunId: FIXTURE.testRunId,
      cursor,
    });

    expect(second.data.failures.length).toBeGreaterThan(0);
  });

  it('refuses a cursor from another org', async () => {
    const h = harness({ argv: TIGHT, queryResponses: FIXTURE.responses });
    const first = await h.call('run_apex_tests', { testRunId: FIXTURE.testRunId });

    const text = await h.callExpectingError('run_apex_tests', {
      testRunId: FIXTURE.testRunId,
      cursor: first.meta.truncation?.cursor,
      targetOrg: 'other',
    });

    expect(text).toContain('CURSOR_ORG_MISMATCH');
  });

  it('survives an org that answers the failure query with nulls', async () => {
    const testRunId = '707000000000009AAA';
    const h = writeHarness({
      queryResponses: {
        [testRunResultQuery(testRunId)]: {
          done: true,
          totalSize: 1,
          records: [{ Status: 'Failed', MethodsFailed: 3, MethodsCompleted: 3 }],
        },
        [testFailureQuery(testRunId)]: {
          done: true,
          totalSize: 3,
          records: [null, { MethodName: 'testOne' }, 42] as unknown[],
        },
      },
    });

    const envelope = await h.call<{ failures: { className: string; methodName: string }[] }>(
      'run_apex_tests',
      { testRunId },
    );

    expect(envelope.data.failures).toHaveLength(3);
    expect(envelope.data.failures[1]).toMatchObject({
      className: 'Unknown',
      methodName: 'testOne',
    });
  });

  it('row 13: a persistent rate limit on the enqueue becomes API_LIMIT_EXHAUSTED', async () => {
    const h = writeHarness({
      writeFailures: {
        enqueueApexTests: () =>
          Object.assign(new Error('REQUEST_LIMIT_EXCEEDED'), { errorCode: RATE_LIMIT_CODE }),
      },
    });

    const text = await h.callExpectingError('run_apex_tests', { classNames: ['AccountTest'] });

    expect(text).toContain('API_LIMIT_EXHAUSTED');
    expect(text).toContain('Nothing was started');
    expect(h.provider.writes.enqueueApexTests).toBe(5);
  });
});

// --- Descriptions are the API (§9.1) -----------------------------------------

describe('the Tier 1 descriptions', () => {
  const catalog = buildToolCatalog(writeHarness().ctx);

  for (const name of TIER_1_TOOL_NAMES) {
    const tool = catalog.find((candidate) => candidate.name === name);

    it(`${name} names a cheaper path, a cost, a bound and a failure with its fix`, () => {
      const description = tool?.description ?? '';

      expect(description).toMatch(/Costs? /);
      expect(description).toMatch(/Cheaper path|cheaper/);
      expect(description).toMatch(/budget-bounded|bounded|budget/);
      // Every failure names both the failure and the fix.
      expect(description).toContain('API_LIMIT_EXHAUSTED');
      expect(description).toContain('PRODUCTION_WRITE_NOT_ALLOWED');
    });
  }

  it('deploy_validate opens with the decision boundary and the cheaper tool', () => {
    const description = catalog.find((tool) => tool.name === 'deploy_validate')?.description ?? '';

    expect(description.startsWith('Validate that local Salesforce source')).toBe(true);
    expect(description).toContain('get_deploy_status');
  });

  it('run_apex_tests points at the resource that costs no tool call', () => {
    const description = catalog.find((tool) => tool.name === 'run_apex_tests')?.description ?? '';

    expect(description).toContain('org://coverage');
    expect(description).toContain('list_apex_classes');
  });
});

// --- The failure catalogue ----------------------------------------------------

describe('error codes reaching the model', () => {
  it('renders every Tier 1 refusal as code, message and remediation', async () => {
    const h = writeHarness({ identity: PRODUCTION });

    const text = await h.callExpectingError('deploy_validate', { sourcePath: 'force-app' });
    const [firstLine, ...rest] = text.split('\n');

    expect(firstLine).toMatch(/^PRODUCTION_WRITE_NOT_ALLOWED: /);
    expect(rest.join('\n')).toMatch(/^Remediation: /);
  });

  it('uses the shared error type rather than a bespoke one', () => {
    expect(() => validationDeployOptions({ testLevel: 'RunSpecifiedTests' })).toThrow(SfMcpError);
    expect(() => buildEnqueueRequest({ testLevel: 'RunSpecifiedTests' })).toThrow(SfMcpError);
  });

  it('failedDeploy’s three errors still fit, so the fixture stays a control', async () => {
    const h = writeHarness({
      deployId: '0Af000000000001AAA',
      deployResponses: { '0Af000000000001AAA': failedDeploy() },
    });

    const envelope = await h.call<{ failures: unknown[] }>('deploy_validate', {
      sourcePath: 'force-app',
      wait: 5,
    });

    expect(envelope.data.failures).toHaveLength(5);
    expect(envelope.meta.truncation).toBeNull();
  });
});
