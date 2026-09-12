/**
 * The two Tier 2 tools, through the real catalog. DESIGN.md §8.1, §8.2, §8.4,
 * §8.5, §9.2, failure-table rows 12, 17–19.
 *
 * Every test here exercises a tool through `handler`, the entry point the MCP
 * SDK calls, over the fake org. Four properties are asserted with the fake's
 * write counters rather than inferred:
 *
 *  - **Absent** without `--allow-write --allow-mutating`, and refused at the
 *    handler if a mis-registration ever let one through.
 *  - **A preview executes nothing.** No token means a plan, a token, and zero
 *    write calls. The plan is refused whole rather than shortened when it does
 *    not fit the budget.
 *  - **A confirmation executes exactly once.** The same token again, an expired
 *    token, a token for different arguments, for another org, or from another
 *    server are each refused — and refused *without* a write.
 *  - **The result of a call that ran is always reported.** Hostile org responses
 *    become refusals that say the code may have run, never a clean success.
 */

import { describe, expect, it } from 'vitest';

import { estimateTokensOfJson } from '../../src/context/budget.js';
import { SafetyTier } from '../../src/safety/tiers.js';
import { CONFIRMATION_TTL_MS } from '../../src/safety/writeGate.js';
import { MAX_APEX_BODY_CHARS } from '../../src/salesforce/anonymousApex.js';
import { buildPreviewQuery, validateDml } from '../../src/salesforce/dml.js';
import { assumedProductionIdentity, toOrgIdentity } from '../../src/salesforce/orgIdentity.js';
import type { QueryResult } from '../../src/salesforce/orgProvider.js';
import { planRegistration } from '../../src/server/registry.js';
import {
  TIER_0_TOOL_NAMES,
  TIER_1_TOOL_NAMES,
  TIER_2_TOOL_NAMES,
  buildToolCatalog,
} from '../../src/tools/index.js';
import type { ChangePlan } from '../../src/types.js';
import { SANDBOX_ROW } from '../fixtures/fakeOrgProvider.js';
import { harness, type HarnessOptions } from '../fixtures/harness.js';

const MUTATING = ['--allow-write', '--allow-mutating'];
const PRODUCTION = toOrgIdentity({ ...SANDBOX_ROW, IsSandbox: false });
const UNIDENTIFIABLE = assumedProductionIdentity('00D000000000009AAA');

const ID_1 = '006000000000001AAA';
const ID_2 = '006000000000002AAA';
const CODE = "System.debug('hello');";

function mutatingHarness(options: HarnessOptions = {}) {
  return harness({ argv: MUTATING, ...options });
}

interface ApexPreview {
  executed: false;
  plan: ChangePlan;
  unknowns: string[];
  nextStep: string;
}

interface ApexResult {
  executed: true;
  compiled: boolean;
  succeeded: boolean;
  nextStep: string;
  debugLog?: string;
  debugLogComplete?: boolean;
  debugLogBytesDropped?: number;
  debugLogUnavailable?: string;
  compileProblem?: string;
  exceptionMessage?: string;
  outcomeUnknown?: string;
}

interface DmlPreview {
  applied: false;
  operation: string;
  sobject: string;
  recordCount: number;
  plan: ChangePlan;
  unknowns: string[];
  nextStep: string;
}

interface DmlResult {
  applied: boolean;
  ids?: string[];
  idCount?: number;
  failures?: { index: number; statusCode: string; message: string; id?: string }[];
  failureCount?: number;
  rolledBackCount?: number;
  createdCount?: number;
  nextStep: string;
}

/** The exact SOQL the preview will issue, so a canned response can be keyed by it. */
function previewSoql(
  input: Parameters<typeof validateDml>[0],
  extraColumns: readonly string[] = [],
): string {
  const soql = buildPreviewQuery(validateDml(input), extraColumns);
  if (soql === null) throw new Error('this operation reads nothing');
  return soql;
}

function rows(records: Record<string, unknown>[]): QueryResult<unknown> {
  return { done: true, totalSize: records.length, records };
}

// --- Row 17: the tier gate ---------------------------------------------------

describe('row 17: Tier 2 tools are absent without --allow-mutating', () => {
  it('withholds both by default and under --allow-write alone', () => {
    for (const argv of [[], ['--allow-write']]) {
      const h = harness({ argv });
      const plan = planRegistration(buildToolCatalog(h.ctx), h.config.maxTier);

      for (const name of TIER_2_TOOL_NAMES) {
        expect(plan.toRegister.map((tool) => tool.name)).not.toContain(name);
        expect(plan.withheld.map((tool) => tool.name)).toContain(name);
      }
    }
  });

  it('registers both, after every lower tier, under both flags', () => {
    const h = mutatingHarness();
    const plan = planRegistration(buildToolCatalog(h.ctx), h.config.maxTier);

    expect(plan.toRegister.map((tool) => tool.name)).toEqual([
      ...TIER_0_TOOL_NAMES,
      ...TIER_1_TOOL_NAMES,
      ...TIER_2_TOOL_NAMES,
    ]);
    expect(plan.withheld).toEqual([]);
  });

  it('declares both at the mutating tier', () => {
    const byName = new Map(buildToolCatalog(mutatingHarness().ctx).map((t) => [t.name, t.tier]));

    for (const name of TIER_2_TOOL_NAMES) {
      expect(byName.get(name)).toBe(SafetyTier.Mutating);
    }
  });

  it('refuses at the handler too, naming both flags, if a mis-registration got one through', async () => {
    const readOnly = harness({ argv: ['--allow-write'] });
    const tool = buildToolCatalog(readOnly.ctx).find((t) => t.name === 'execute_anonymous_apex');

    const result = await tool!.handler({ apexCode: CODE });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('WRITE_NOT_ALLOWED');
    expect(result.content[0]?.text).toContain('--allow-write --allow-mutating');
    expect(readOnly.provider.writes.executeAnonymousApex).toBe(0);
  });

  it('declares confirmationToken and targetOrg in both input schemas', () => {
    const h = mutatingHarness();

    for (const name of TIER_2_TOOL_NAMES) {
      const schema = JSON.stringify(h.tool(name).inputSchema);
      expect(schema).toContain('confirmationToken');
      expect(schema).toContain('targetOrg');
    }
  });
});

// --- Rows 18 and 12: production and API budget, before anything else --------

describe('row 18: a production org is refused before a preview is even built', () => {
  it.each([
    ['production', PRODUCTION],
    ['unidentifiable (assumed production)', UNIDENTIFIABLE],
  ])('refuses execute_anonymous_apex on a %s org', async (_label, identity) => {
    const h = mutatingHarness({ identity });

    const text = await h.callExpectingError('execute_anonymous_apex', { apexCode: CODE });

    expect(text).toContain('PRODUCTION_WRITE_NOT_ALLOWED');
    expect(text).toContain('--allow-production-write');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });

  it('refuses dml_records on a production org, with no query issued', async () => {
    const h = mutatingHarness({ identity: PRODUCTION });

    const text = await h.callExpectingError('dml_records', {
      operation: 'insert',
      sobject: 'Account',
      records: [{ Name: 'x' }],
    });

    expect(text).toContain('PRODUCTION_WRITE_NOT_ALLOWED');
    expect(h.provider.writes.runDml).toBe(0);
    expect(h.provider.queries).toEqual([]);
  });

  it('previews and executes against production once --allow-production-write is given', async () => {
    const h = harness({ argv: [...MUTATING, '--allow-production-write'], identity: PRODUCTION });

    const preview = await h.call<ApexPreview>('execute_anonymous_apex', { apexCode: CODE });
    expect(preview.data.plan.requiresProductionFlag).toBe(true);

    await h.call<ApexResult>('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: preview.data.plan.confirmationToken,
    });
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
  });
});

describe('row 12: API budget gate', () => {
  it('refuses a Tier 2 preview at 98% consumed and reads nothing', async () => {
    const h = mutatingHarness({
      limitsResponse: { DailyApiRequests: { Max: 15_000, Remaining: 300 } },
    });

    const text = await h.callExpectingError('dml_records', {
      operation: 'update',
      sobject: 'Account',
      records: [{ Id: ID_1, Name: 'x' }],
    });

    expect(text).toContain('API_LIMIT_EXHAUSTED');
    expect(h.provider.queries).toEqual([]);
    expect(h.provider.writes.runDml).toBe(0);
  });
});

// --- execute_anonymous_apex --------------------------------------------------

describe('execute_anonymous_apex: the preview', () => {
  it('returns the code verbatim as the plan, a token, and runs nothing', async () => {
    const h = mutatingHarness();

    const envelope = await h.call<ApexPreview>('execute_anonymous_apex', { apexCode: CODE });
    const { data } = envelope;

    expect(data.executed).toBe(false);
    expect(data.plan.kind).toBe('anonymous-apex');
    expect(data.plan.effects).toEqual([
      { verb: 'execute', target: 'AnonymousBlock', detail: CODE },
    ]);
    expect(data.plan.confirmationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(data.plan.reversible).toBe(false);
    expect(data.plan.targetOrg.alias).toBe('uat');
    expect(data.unknowns.length).toBeGreaterThan(0);
    expect(data.nextStep).toContain('Nothing has run');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
    expect(h.ctx.confirmations.liveCount).toBe(1);
  });

  it('puts includeDebugLog inside the hash, so a confirmation cannot switch logging on', async () => {
    const h = mutatingHarness();

    const quiet = await h.call<ApexPreview>('execute_anonymous_apex', { apexCode: CODE });
    const logged = await h.call<ApexPreview>('execute_anonymous_apex', {
      apexCode: CODE,
      includeDebugLog: true,
    });

    expect(logged.data.plan.confirmationToken).not.toBe(quiet.data.plan.confirmationToken);
    expect(logged.data.plan.summary).toContain('returning the debug log');
  });

  it('refuses a body over the cap before anything is issued', async () => {
    const h = mutatingHarness();

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: 'x'.repeat(MAX_APEX_BODY_CHARS + 1),
    });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain(`${MAX_APEX_BODY_CHARS + 1} characters`);
    expect(text).toContain('deploy_validate');
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });

  it('refuses a plan that does not fit the budget rather than shortening it', async () => {
    // Under the cap, but over a small budget: the plan must contain the code in
    // full, so the only honest answer is RESULT_TOO_LARGE with nothing issued.
    const h = harness({ argv: [...MUTATING, '--max-response-tokens', '1500'] });

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: 'System.debug(1);\n'.repeat(400),
    });

    expect(text).toContain('RESULT_TOO_LARGE');
    expect(h.ctx.confirmations.liveCount).toBe(0);
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
  });
});

describe('execute_anonymous_apex: the confirmation', () => {
  async function preview(h: ReturnType<typeof harness>, args: Record<string, unknown> = {}) {
    const envelope = await h.call<ApexPreview>('execute_anonymous_apex', {
      apexCode: CODE,
      ...args,
    });
    return envelope.data.plan.confirmationToken;
  }

  it('executes exactly once with the token from its own preview', async () => {
    const h = mutatingHarness();
    const token = await preview(h);

    const envelope = await h.call<ApexResult>('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
    });

    expect(envelope.data).toMatchObject({ executed: true, compiled: true, succeeded: true });
    expect(envelope.data.nextStep).toContain('committed');
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
    expect(h.provider.executedApex).toEqual([{ apexCode: CODE, includeDebugLog: false }]);
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });

  it('row 19: refuses the same token a second time, and runs nothing', async () => {
    const h = mutatingHarness();
    const token = await preview(h);
    await h.call('execute_anonymous_apex', { apexCode: CODE, confirmationToken: token });

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
    });

    expect(text).toContain('CONFIRMATION_MISMATCH');
    expect(text).toContain('already been used');
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
  });

  it('refuses a token after five minutes, on the virtual clock', async () => {
    const h = mutatingHarness();
    const token = await preview(h);
    h.clock.advance(CONFIRMATION_TTL_MS + 1);

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
    });

    expect(text).toContain('CONFIRMATION_EXPIRED');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
  });

  it('row 19: refuses a token presented with different code, and spends it', async () => {
    const h = mutatingHarness();
    const token = await preview(h);

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: 'delete [SELECT Id FROM Account];',
      confirmationToken: token,
    });

    expect(text).toContain('CONFIRMATION_MISMATCH');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
    // Consumed before compared: the original code cannot use it now either.
    const again = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
    });
    expect(again).toContain('already been used');
  });

  it('refuses a token against another org, naming both orgs', async () => {
    const h = mutatingHarness();
    const token = await preview(h);

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
      targetOrg: 'other',
    });

    expect(text).toContain('CONFIRMATION_MISMATCH');
    expect(text).toContain('issued for org "uat"');
    expect(text).toContain('presented against "other"');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
  });

  it('refuses a token issued by another server, even one with the same nonce', async () => {
    const first = mutatingHarness({ processNonce: 'shared' });
    const second = mutatingHarness({ processNonce: 'shared' });
    const token = await preview(first);

    const text = await second.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: token,
    });

    expect(text).toContain('not issued by this server');
    expect(second.provider.writes.executeAnonymousApex).toBe(0);
  });

  it('refuses a token that was never issued at all', async () => {
    const h = mutatingHarness();

    const text = await h.callExpectingError('execute_anonymous_apex', {
      apexCode: CODE,
      confirmationToken: 'f'.repeat(64),
    });

    expect(text).toContain('CONFIRMATION_MISMATCH');
    expect(h.provider.writes.executeAnonymousApex).toBe(0);
  });
});

describe('execute_anonymous_apex: reporting what ran', () => {
  async function run(options: HarnessOptions, args: Record<string, unknown> = {}) {
    const h = mutatingHarness(options);
    const preview = await h.call<ApexPreview>('execute_anonymous_apex', {
      apexCode: CODE,
      ...args,
    });
    const result = await h.raw('execute_anonymous_apex', {
      apexCode: CODE,
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });
    return { h, result, text: result.content[0]?.text ?? '' };
  }

  it('reports a compile failure as nothing ran, with the line', async () => {
    const { h, result, text } = await run({
      executeAnonymousResponse: {
        compiled: false,
        diagnostic: [{ compileProblem: 'Unexpected token', lineNumber: 2 }],
      },
    });

    expect(result.isError).not.toBe(true);
    const { data } = JSON.parse(text) as { data: ApexResult };
    expect(data).toMatchObject({
      executed: true,
      compiled: false,
      succeeded: false,
      compileProblem: 'Unexpected token',
    });
    expect(data.nextStep).toContain('nothing ran');
    expect(data.nextStep).toContain('line 2');
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
  });

  it('reports a runtime failure as having run, with the exception', async () => {
    const { text } = await run({
      executeAnonymousResponse: {
        compiled: 'true',
        success: 'false',
        diagnostic: [{ exceptionMessage: 'System.LimitException: Too many SOQL queries: 101' }],
      },
    });

    const { data } = JSON.parse(text) as { data: ApexResult };
    expect(data.compiled).toBe(true);
    expect(data.exceptionMessage).toContain('Too many SOQL queries');
    expect(data.nextStep).toContain('partial effect');
  });

  it('refuses to characterise a response with no compile verdict, after the code ran', async () => {
    const { h, result, text } = await run({ executeAnonymousResponse: {} });

    expect(result.isError).toBe(true);
    expect(text).toContain('UPSTREAM_ERROR');
    expect(text).toContain('cannot tell you whether your code ran');
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
  });

  it('reports an unknown outcome when the block compiled but the org gave no verdict', async () => {
    const { text } = await run({ executeAnonymousResponse: { compiled: true } });

    const { data } = JSON.parse(text) as { data: ApexResult };
    expect(data.outcomeUnknown).toContain('it did run');
    expect(data.nextStep).toContain('re-running is not safe');
  });

  it('returns no log unless asked, and the whole log when it fits', async () => {
    const log = 'USER_DEBUG|[1]|DEBUG|hello\nEXECUTION_FINISHED';
    const quiet = await run({
      executeAnonymousResponse: { compiled: true, success: true, logs: log },
    });
    const logged = await run(
      { executeAnonymousResponse: { compiled: true, success: true, logs: log } },
      { includeDebugLog: true },
    );

    expect(JSON.parse(quiet.text) as { data: ApexResult }).not.toHaveProperty('data.debugLog');
    const { data } = JSON.parse(logged.text) as { data: ApexResult };
    expect(data.debugLog).toBe(log);
    expect(data.debugLogComplete).toBe(true);
    expect(logged.h.provider.executedApex[0]?.includeDebugLog).toBe(true);
  });

  it('returns the END of an oversized log, labelled, inside the budget', async () => {
    const lines = Array.from(
      { length: 3_000 },
      (_, i) => `${String(i).padStart(5, '0')}|line ${i}`,
    );
    const log = lines.join('\n');
    const h = harness({
      argv: [...MUTATING, '--max-response-tokens', '2000'],
      executeAnonymousResponse: { compiled: true, success: true, logs: log },
    });
    const preview = await h.call<ApexPreview>('execute_anonymous_apex', {
      apexCode: CODE,
      includeDebugLog: true,
    });

    const result = await h.raw('execute_anonymous_apex', {
      apexCode: CODE,
      includeDebugLog: true,
      confirmationToken: preview.data.plan.confirmationToken,
    });
    const text = result.content[0]?.text ?? '';

    expect(result.isError).not.toBe(true);
    expect(estimateTokensOfJson(text)).toBeLessThanOrEqual(2000);
    const { data } = JSON.parse(text) as { data: ApexResult };
    expect(data.debugLogComplete).toBe(false);
    expect(data.debugLogBytesDropped).toBeGreaterThan(0);
    expect(data.debugLog?.endsWith(lines[lines.length - 1]!)).toBe(true);
    expect(data.debugLog?.startsWith('00000|')).toBe(false);
  });

  it('says when a log was requested but the org returned none', async () => {
    const { text } = await run(
      { executeAnonymousResponse: { compiled: true, success: true } },
      { includeDebugLog: true },
    );

    expect((JSON.parse(text) as { data: ApexResult }).data.debugLogUnavailable).toContain(
      'did not return one',
    );
  });

  it('reports a rate-limited execution as API_LIMIT_EXHAUSTED without retrying', async () => {
    const rateLimited = Object.assign(
      new Error('REQUEST_LIMIT_EXCEEDED: TotalRequests Limit exceeded.'),
      {
        errorCode: 'REQUEST_LIMIT_EXCEEDED',
      },
    );
    const { h, result, text } = await run({ writeFailures: { executeAnonymousApex: rateLimited } });

    expect(result.isError).toBe(true);
    expect(text).toContain('API_LIMIT_EXHAUSTED');
    expect(h.provider.writes.executeAnonymousApex).toBe(1);
  });
});

// --- dml_records -------------------------------------------------------------

describe('dml_records: insert', () => {
  const args = {
    operation: 'insert',
    sobject: 'Account',
    records: [{ Name: 'Acme' }, { Name: 'Beta', Industry: 'Tech' }],
  };

  it('previews one create per record, reads nothing, and writes nothing', async () => {
    const h = mutatingHarness();

    const { data } = await h.call<DmlPreview>('dml_records', args);

    expect(data.applied).toBe(false);
    expect(data.recordCount).toBe(2);
    expect(data.plan.kind).toBe('dml');
    expect(data.plan.summary).toBe('insert 2 new Account records into "uat"');
    expect(data.plan.effects).toEqual([
      { verb: 'create', target: 'Account', detail: 'Name="Acme"' },
      { verb: 'create', target: 'Account', detail: 'Name="Beta", Industry="Tech"' },
    ]);
    expect(data.unknowns).toHaveLength(2);
    expect(h.provider.queries).toEqual([]);
    expect(h.provider.writes.runDml).toBe(0);
  });

  it('applies exactly once, atomically, and returns the new ids', async () => {
    const h = mutatingHarness();
    const preview = await h.call<DmlPreview>('dml_records', args);

    const { data } = await h.call<DmlResult>('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(data.applied).toBe(true);
    expect(data.ids).toHaveLength(2);
    expect(data.idCount).toBe(2);
    expect(data.nextStep).toContain('do NOT call this tool again');
    expect(h.provider.writes.runDml).toBe(1);
    expect(h.provider.dmlRequests[0]).toMatchObject({
      operation: 'insert',
      sobject: 'Account',
      allOrNone: true,
    });
    expect(h.provider.dmlRequests[0]?.records).toEqual(args.records);
  });

  it('refuses a replayed token without a second write', async () => {
    const h = mutatingHarness();
    const preview = await h.call<DmlPreview>('dml_records', args);
    const token = preview.data.plan.confirmationToken;
    await h.call('dml_records', { ...args, confirmationToken: token });

    const text = await h.callExpectingError('dml_records', { ...args, confirmationToken: token });

    expect(text).toContain('already been used');
    expect(h.provider.writes.runDml).toBe(1);
  });
});

describe('dml_records: argument checks happen before any org call', () => {
  it.each([
    [
      'over the cap',
      {
        operation: 'insert',
        sobject: 'Account',
        records: Array.from({ length: 201 }, () => ({ Name: 'x' })),
      },
      'cap is 200',
    ],
    [
      'a nested value',
      { operation: 'insert', sobject: 'Account', records: [{ Owner: { Id: 'x' } }] },
      // Refused by the schema, before the tool body: the field is named.
      'Owner',
    ],
    [
      'a bad object name',
      { operation: 'insert', sobject: 'Account;', records: [{ Name: 'x' }] },
      'not a Salesforce API name',
    ],
    [
      'an update without Id',
      { operation: 'update', sobject: 'Account', records: [{ Name: 'x' }] },
      'has no Id',
    ],
    [
      'an upsert without externalIdField',
      { operation: 'upsert', sobject: 'Account', records: [{ Ext__c: 'x' }] },
      'needs externalIdField',
    ],
  ])('refuses %s with INVALID_ARGUMENT', async (_label, args, fragment) => {
    const h = mutatingHarness();

    const text = await h.callExpectingError('dml_records', args);

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain(fragment);
    expect(h.provider.queries).toEqual([]);
    expect(h.provider.writes.runDml).toBe(0);
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });
});

describe('dml_records: update', () => {
  const args = {
    operation: 'update' as const,
    sobject: 'Opportunity',
    records: [{ Id: ID_1, Amount: 500 }],
  };
  const soql = previewSoql(args);

  it('reads the org once and shows current → proposed in the plan', async () => {
    const h = mutatingHarness({
      queryResponses: { [soql]: rows([{ Id: ID_1, Amount: 100 }]) },
    });

    const { data } = await h.call<DmlPreview>('dml_records', args);

    expect(h.provider.queries).toEqual([soql]);
    expect(data.plan.effects).toEqual([
      { verb: 'update', target: `Opportunity:${ID_1}`, detail: 'Amount: 100 → 500' },
    ]);
    expect(h.provider.writes.runDml).toBe(0);
  });

  it('refuses at preview, with NOT_FOUND, when a named record is not in the org', async () => {
    const h = mutatingHarness({ queryResponses: { [soql]: rows([]) } });

    const text = await h.callExpectingError('dml_records', args);

    expect(text).toContain('NOT_FOUND');
    expect(text).toContain(ID_1);
    expect(h.provider.writes.runDml).toBe(0);
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });

  it('invalidates the confirmation when the record changes underneath it', async () => {
    // The current values are inside the hashed plan, so a change between
    // preview and confirmation is a different plan, and the token no longer
    // describes what would happen.
    const responses: Record<string, QueryResult<unknown>> = {
      [soql]: rows([{ Id: ID_1, Amount: 100 }]),
    };
    const h = mutatingHarness({ queryResponses: responses });
    const preview = await h.call<DmlPreview>('dml_records', args);
    responses[soql] = rows([{ Id: ID_1, Amount: 250 }]);

    const text = await h.callExpectingError('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(text).toContain('CONFIRMATION_MISMATCH');
    expect(h.provider.writes.runDml).toBe(0);
  });

  it('reports an org refusal as nothing applied, cause first', async () => {
    const h = mutatingHarness({
      queryResponses: { [soql]: rows([{ Id: ID_1, Amount: 100 }]) },
      dmlResponse: [
        {
          success: false,
          errors: [{ statusCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'Amount too high' }],
        },
      ],
    });
    const preview = await h.call<DmlPreview>('dml_records', args);

    const { data } = await h.call<DmlResult>('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(data.applied).toBe(false);
    expect(data.failures).toEqual([
      {
        index: 0,
        id: ID_1,
        statusCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION',
        message: 'Amount too high',
      },
    ]);
    expect(data.nextStep).toContain('Nothing was applied');
    expect(data).not.toHaveProperty('ids');
  });

  it.each([
    ['a short result list', [{ success: true }]],
    ['a null response', null],
    ['a non-list response', { success: true }],
  ])('refuses to report success on %s, and says to query the org', async (_label, dmlResponse) => {
    const two = {
      ...args,
      records: [
        { Id: ID_1, Amount: 1 },
        { Id: ID_2, Amount: 2 },
      ],
    };
    const twoSoql = previewSoql(two);
    const h = mutatingHarness({
      queryResponses: {
        [twoSoql]: rows([
          { Id: ID_1, Amount: 0 },
          { Id: ID_2, Amount: 0 },
        ]),
      },
      dmlResponse,
    });
    const preview = await h.call<DmlPreview>('dml_records', two);

    const text = await h.callExpectingError('dml_records', {
      ...two,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(text).toContain('UPSTREAM_ERROR');
    expect(text).toMatch(/Query the org/);
    expect(h.provider.writes.runDml).toBe(1);
  });
});

describe('dml_records: delete', () => {
  const args = { operation: 'delete' as const, sobject: 'Account', records: [{ Id: ID_1 }] };
  const describe_ = {
    name: 'Account',
    fields: [{ name: 'Id' }, { name: 'Name', nameField: true }],
    childRelationships: [
      { cascadeDelete: true, childSObject: 'Contact', relationshipName: 'Contacts' },
      { cascadeDelete: false, childSObject: 'Opportunity', relationshipName: 'Opportunities' },
    ],
  };

  it('reads the describe and the record, names the record and the cascades', async () => {
    const soql = previewSoql(args, ['Name']);
    const h = mutatingHarness({
      describeResponses: { Account: describe_ },
      queryResponses: { [soql]: rows([{ Id: ID_1, Name: 'Acme' }]) },
    });

    const { data, meta } = await h.call<DmlPreview>('dml_records', args);

    expect(data.plan.effects[0]?.detail).toBe('Name "Acme", and anything that cascades from it');
    expect(data.unknowns.join('\n')).toContain('cascade-deletes their children in: Contact');
    expect(data.unknowns.join('\n')).toContain('recycle bin');
    expect(h.provider.apiCalls.describe).toBe(1);
    expect(meta.apiCalls).toBeGreaterThanOrEqual(2);
  });

  it('says so when the describe could not be read, rather than implying no cascades', async () => {
    const soql = previewSoql(args);
    const h = mutatingHarness({ queryResponses: { [soql]: rows([{ Id: ID_1 }]) } });

    const { data } = await h.call<DmlPreview>('dml_records', args);

    expect(data.unknowns.join('\n')).toContain('could not read the object describe');
    expect(data.plan.effects[0]?.detail).toBe(
      'the whole record, plus anything that cascades from it',
    );
  });

  it('sends only ids to the org, atomically', async () => {
    const soql = previewSoql(args);
    const h = mutatingHarness({ queryResponses: { [soql]: rows([{ Id: ID_1 }]) } });
    const preview = await h.call<DmlPreview>('dml_records', args);

    const { data } = await h.call<DmlResult>('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(data.applied).toBe(true);
    expect(data.nextStep).toContain('recycle bin');
    expect(h.provider.dmlRequests[0]).toMatchObject({ operation: 'delete', allOrNone: true });
  });
});

describe('dml_records: upsert', () => {
  const args = {
    operation: 'upsert' as const,
    sobject: 'Account',
    externalIdField: 'Ext__c',
    records: [
      { Ext__c: 'A-1', Name: 'Acme' },
      { Ext__c: 'A-2', Name: 'New' },
    ],
  };
  const soql = previewSoql(args);

  it('says per record whether it would create or update, and counts both in the summary', async () => {
    const h = mutatingHarness({
      queryResponses: { [soql]: rows([{ Id: ID_1, Ext__c: 'A-1', Name: 'Old' }]) },
    });

    const { data } = await h.call<DmlPreview>('dml_records', args);

    expect(data.plan.summary).toBe(
      'upsert 2 Account records in "uat" on Ext__c: 1 match existing records and 1 would be created',
    );
    expect(data.plan.effects.map((effect) => effect.verb)).toEqual(['update', 'create']);
    expect(data.unknowns.join('\n')).toContain('could flip one');
  });

  it('refuses when two org records match one external id', async () => {
    const h = mutatingHarness({
      queryResponses: {
        [soql]: rows([
          { Id: ID_1, Ext__c: 'A-1' },
          { Id: ID_2, Ext__c: 'A-1' },
        ]),
      },
    });

    const text = await h.callExpectingError('dml_records', args);

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain('no single outcome');
  });

  it('reports the created count after an applied upsert', async () => {
    const h = mutatingHarness({
      queryResponses: { [soql]: rows([{ Id: ID_1, Ext__c: 'A-1', Name: 'Old' }]) },
      dmlResponse: [
        { id: ID_1, success: true, created: false },
        { id: ID_2, success: true, created: true },
      ],
    });
    const preview = await h.call<DmlPreview>('dml_records', args);

    const { data } = await h.call<DmlResult>('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });

    expect(data).toMatchObject({ applied: true, createdCount: 1, ids: [ID_1, ID_2] });
    expect(h.provider.dmlRequests[0]).toMatchObject({ externalIdField: 'Ext__c', allOrNone: true });
  });
});

describe('dml_records: the budget', () => {
  it('refuses a plan that does not fit rather than emitting it with effects missing', async () => {
    const h = harness({ argv: [...MUTATING, '--max-response-tokens', '2000'] });

    const text = await h.callExpectingError('dml_records', {
      operation: 'insert',
      sobject: 'Account',
      records: Array.from({ length: 200 }, (_, i) => ({
        Name: `Account number ${i}`,
        Industry: 'Technology',
      })),
    });

    expect(text).toContain('RESULT_TOO_LARGE');
    expect(h.provider.writes.runDml).toBe(0);
    expect(h.ctx.confirmations.liveCount).toBe(0);
  });

  it('reports every id after an applied insert, inside the budget', async () => {
    const h = harness({ argv: [...MUTATING, '--max-response-tokens', '3000'] });
    const args = {
      operation: 'insert',
      sobject: 'Account',
      records: Array.from({ length: 60 }, (_, i) => ({ Name: `A${i}` })),
    };
    const preview = await h.call<DmlPreview>('dml_records', args);

    const result = await h.raw('dml_records', {
      ...args,
      confirmationToken: preview.data.plan.confirmationToken,
    });
    const text = result.content[0]?.text ?? '';

    expect(result.isError).not.toBe(true);
    expect(estimateTokensOfJson(text)).toBeLessThanOrEqual(3000);
    const { data } = JSON.parse(text) as { data: DmlResult };
    expect(data.applied).toBe(true);
    expect(data.ids).toHaveLength(60);
    expect(data.idCount).toBe(60);
  });
});

// --- Descriptions are the API (§9.1) -----------------------------------------

describe('the Tier 2 descriptions', () => {
  const h = mutatingHarness();

  it.each([...TIER_2_TOOL_NAMES])(
    '%s names a cost, a bound, a cheaper path and a failure with its fix',
    (name) => {
      const description = h.tool(name).description;

      expect(description.toLowerCase()).toMatch(/api call/);
      expect(description.toLowerCase()).toMatch(/budget|bounded|cap/);
      expect(description.toLowerCase()).toMatch(/prefer|instead|use .* for|rather than/);
      expect(description).toContain('PRODUCTION_WRITE_NOT_ALLOWED');
      expect(description).toContain('confirmationToken');
    },
  );

  it('execute_anonymous_apex opens by saying it is the most dangerous tool', () => {
    expect(h.tool('execute_anonymous_apex').description).toContain('most dangerous tool');
  });

  it('dml_records says the cap is the atomicity boundary and names the bulk alternative', () => {
    const description = h.tool('dml_records').description;

    expect(description).toContain('atomicity boundary');
    expect(description).toContain('sf data import');
  });
});

describe('org errors reaching the model (first real-org run)', () => {
  it('renders an unknown object as NOT_FOUND with lookup advice, not as "retry"', async () => {
    const h = mutatingHarness();

    const text = await h.callExpectingError('describe_object', { object: 'NoSuchObject__c' });

    expect(text).toMatch(/^NOT_FOUND: /);
    expect(text).toContain('describe_object');
    expect(text).not.toContain('then retry');
  });

  it('renders a field the org does not have as INVALID_ARGUMENT', async () => {
    const soql = previewSoql({
      operation: 'update',
      sobject: 'Account',
      records: [{ Id: ID_1, Nope__c: 1 }],
    });
    void soql;
    const h = mutatingHarness({
      failures: {
        query: Object.assign(new Error("No such column 'Nope__c' on entity 'Account'."), {
          errorCode: 'INVALID_FIELD',
        }),
      },
    });

    const text = await h.callExpectingError('dml_records', {
      operation: 'update',
      sobject: 'Account',
      records: [{ Id: ID_1, Nope__c: 1 }],
    });

    expect(text).toMatch(/^INVALID_ARGUMENT: /);
    expect(text).toContain('INVALID_FIELD');
    expect(text).toContain("No such column 'Nope__c'");
    expect(h.provider.writes.runDml).toBe(0);
  });
});
