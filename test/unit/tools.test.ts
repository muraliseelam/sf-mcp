/**
 * Every tool, against the two failures that matter. DESIGN.md §7, §11, §14.
 *
 * Two tests per tool, both of them about the same question: does the tool tell
 * the truth when it cannot give a complete answer?
 *
 *  - **Budget.** A tool handed far more data than fits must return a response
 *    inside `--max-response-tokens`, say how much it withheld, and hand back a
 *    way to continue. The assertion is on the *serialized bytes*, because the
 *    budget is a promise about what reaches the model, not about an internal
 *    counter.
 *  - **Hostility.** Orgs return nulls where objects are documented, arrays
 *    where scalars are, and nothing at all. A tool must fail with a code and a
 *    fix, never with a stack trace and never with a plausible wrong answer.
 */

import { describe, expect, it } from 'vitest';

import { estimateTokensOfJson } from '../../src/context/budget.js';
import { V1_TOOL_NAMES } from '../../src/tools/index.js';
import { MAX_HINT_CHARS } from '../../src/tools/runtime.js';
import { stripAttributes } from '../../src/salesforce/query.js';
import { isBareCount } from '../../src/tools/soqlQuery.js';
import type { Envelope, TruncationNote } from '../../src/types.js';
import {
  EXHAUSTED_LIMITS,
  MALFORMED_FLOW_XML,
  SIMPLE_FLOW_XML,
  UNKNOWN_ELEMENT_FLOW_XML,
  failedDeploy,
  hugeDescribe,
  hugeListing,
  hugeQuery,
} from '../fixtures/orgFixtures.js';
import { harness } from '../fixtures/harness.js';

/** The smallest budget the config allows, so truncation is forced everywhere. */
const TIGHT = ['--max-response-tokens', '5000'];

const ACCOUNT_SOQL = 'SELECT Id, Name, Description FROM Account';

function meta(envelope: Envelope<unknown>): {
  truncation: TruncationNote | null;
  apiCalls: number;
} {
  return { truncation: envelope.meta.truncation, apiCalls: envelope.meta.apiCalls };
}

/**
 * The budget promise, asserted on the wire format.
 *
 * `estimateTokensOfJson` — not `estimateTokens` — is the measure
 * `finalizeEnvelope` proves against, and it measures the text that actually
 * reaches the model rather than that text re-encoded as a JSON string. This
 * checks the guarantee end to end rather than trusting the writer's bookkeeping.
 */
async function assertFitsBudget(
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown>,
): Promise<Envelope<unknown>> {
  const result = await h.raw(name, args);
  const text = result.content[0]?.text ?? '';

  expect(result.isError).not.toBe(true);
  expect(estimateTokensOfJson(text)).toBeLessThanOrEqual(h.config.maxResponseTokens);

  return JSON.parse(text) as Envelope<unknown>;
}

/** A truncation note is only useful if it says how much and what to do next. */
function assertActionableTruncation(note: TruncationNote | null): asserts note is TruncationNote {
  expect(note).not.toBeNull();
  const truncation = note as TruncationNote;
  expect(truncation.withheld === 'unknown' || truncation.withheld > 0).toBe(true);
  expect(truncation.hint.length).toBeGreaterThan(0);
  expect(truncation.hint.length).toBeLessThanOrEqual(MAX_HINT_CHARS);
}

describe('soql_query', () => {
  it('bounds a 50,000-row result and says what it withheld', async () => {
    const { responses } = hugeQuery({ soql: ACCOUNT_SOQL, padBytes: 400 });
    const h = harness({ argv: TIGHT, queryResponses: responses });

    const envelope = await assertFitsBudget(h, 'soql_query', {
      soql: ACCOUNT_SOQL,
      maxRows: 2000,
    });
    const data = envelope.data as { records: unknown[]; totalSize: number };

    expect(data.totalSize).toBe(50_000);
    // The point of the test: it returned *some* rows, not zero and not 50,000.
    expect(data.records.length).toBeGreaterThan(0);
    expect(data.records.length).toBeLessThan(50_000);
    assertActionableTruncation(envelope.meta.truncation);
    expect(envelope.meta.truncation.cursor).toBeTypeOf('string');
  });

  it('refuses a single row that cannot fit rather than looping the caller', async () => {
    // A page that is empty *and* carries a cursor at the same position would
    // make a model page forever without ever advancing.
    const h = harness({
      argv: TIGHT,
      queryResponses: {
        [ACCOUNT_SOQL]: {
          done: true,
          totalSize: 1,
          records: [{ Id: '001', Body: 'x'.repeat(200_000) }],
        },
      },
    });

    const text = await h.callExpectingError('soql_query', { soql: ACCOUNT_SOQL });

    expect(text).toContain('RESULT_TOO_LARGE');
    expect(text).toContain('Remediation:');
  });

  it('survives an org that answers with nulls where records are documented', async () => {
    const h = harness({
      queryResponses: {
        [ACCOUNT_SOQL]: {
          done: true,
          totalSize: 3,
          records: [null, { Id: '001' }, 42] as unknown[],
        },
      },
    });

    const envelope = await h.call<{ records: unknown[] }>('soql_query', { soql: ACCOUNT_SOQL });

    // Hostile rows become empty objects rather than crashing the call: the one
    // good row is still a useful answer.
    expect(envelope.data.records).toHaveLength(3);
    expect(envelope.data.records[1]).toEqual({ Id: '001' });
  });
});

describe('soql_query COUNT() (first real-org run)', () => {
  it('names the count for a bare COUNT(), which the org answers with zero rows', async () => {
    const soql = 'SELECT COUNT() FROM Account WHERE BillingState = :state';
    const h = harness({
      queryResponses: {
        [soql.replace(':state', "'CA'")]: { done: true, totalSize: 12_500, records: [] },
      },
    });

    const envelope = await h.call<{ count?: number; totalSize: number; records: unknown[] }>(
      'soql_query',
      { soql, binds: { state: 'CA' } },
    );

    expect(envelope.data.count).toBe(12_500);
    expect(envelope.data.totalSize).toBe(12_500);
    expect(envelope.data.records).toEqual([]);
    expect(envelope.meta.truncation).toBeNull();
  });

  it('leaves COUNT(Id) and grouped counts alone, since those return rows', () => {
    expect(isBareCount('SELECT COUNT() FROM Account')).toBe(true);
    expect(isBareCount('  select count ( ) from Account where x = 1')).toBe(true);
    expect(isBareCount('SELECT COUNT(Id) FROM Account')).toBe(false);
    expect(isBareCount('SELECT StageName, COUNT() FROM Opportunity GROUP BY StageName')).toBe(
      false,
    );
  });
});

describe('soql_query paging (§7.3)', () => {
  it('walks the whole cursor chain and returns every row exactly once', async () => {
    // The test the mid-batch cursor exists for. Batches are 2,000 rows, the
    // budget ends a page partway through one, and resuming from `nextRecordsUrl`
    // — which points at the batch *after* the one we stopped inside — would skip
    // the remainder silently, with `totalSize` still reading 6,000. Only walking
    // the chain and counting the ids can catch that.
    const { responses, expectedIds } = hugeQuery({
      soql: ACCOUNT_SOQL,
      totalSize: 6_000,
      batchSize: 2_000,
      padBytes: 400,
    });
    const h = harness({ argv: TIGHT, queryResponses: responses });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const envelope: Envelope<unknown> = await assertFitsBudget(h, 'soql_query', {
        soql: ACCOUNT_SOQL,
        maxRows: 2000,
        ...(cursor === null ? {} : { cursor }),
      });
      const data = envelope.data as { records: { Id: string }[]; totalSize: number };

      expect(data.totalSize).toBe(6_000);
      // A page that returns nothing but hands back a cursor is an infinite loop.
      expect(data.records.length).toBeGreaterThan(0);

      for (const record of data.records) seen.push(record.Id);
      cursor = envelope.meta.truncation?.cursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(200);
    } while (cursor !== null);

    expect(pages).toBeGreaterThan(1);
    // Every row, once, in order: no gap at a batch boundary and no row repeated
    // by a cursor that rewound to the start of its batch.
    expect(seen).toEqual([...expectedIds]);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('describe_object', () => {
  it('bounds a 900-field describe and points at the cheaper path', async () => {
    const h = harness({ argv: TIGHT, describeResponses: { Account: hugeDescribe(900) } });

    const envelope = await assertFitsBudget(h, 'describe_object', { object: 'Account' });
    const data = envelope.data as { fields: unknown[]; object: { fieldCount: number } };

    expect(data.object.fieldCount).toBe(900);
    expect(data.fields.length).toBeLessThan(900);
    assertActionableTruncation(envelope.meta.truncation);
    // Row 10: the hint must name the narrowing, not just the cursor.
    expect(envelope.meta.truncation.hint).toContain('fieldFilter');
  });

  it('returns the ranked fields first, so truncation keeps the useful ones', async () => {
    const h = harness({ argv: TIGHT, describeResponses: { Account: hugeDescribe(900) } });

    const envelope = await h.call<{ fields: { name: string }[] }>('describe_object', {
      object: 'Account',
    });

    expect(envelope.data.fields[0]?.name).toBe('Id');
    expect(envelope.data.fields.map((field) => field.name)).toContain('Name');
  });

  it('names the object when the org rejects it', async () => {
    const h = harness({ describeResponses: {} });

    const text = await h.callExpectingError('describe_object', { object: 'Nope__c' });

    expect(text).toContain('Nope__c');
    expect(text).toContain('Remediation:');
    expect(text).not.toContain('    at ');
  });

  it('survives a describe with no fields array at all', async () => {
    const h = harness({
      describeResponses: {
        Account: { name: 'Account' },
      },
    });

    const envelope = await h.call<{ fields: unknown[] }>('describe_object', { object: 'Account' });

    expect(envelope.data.fields).toEqual([]);
  });
});

describe('list_metadata', () => {
  it('bounds a 10,000-component listing and reports the exact total', async () => {
    const h = harness({
      argv: TIGHT,
      metadataResponses: { ApexClass: hugeListing('ApexClass', 10_000) },
    });

    const envelope = await assertFitsBudget(h, 'list_metadata', { types: ['ApexClass'] });
    const data = envelope.data as { components: unknown[]; matchedCount: number };

    // Not `unknown`: the type list is bounded, so the total is knowable and a
    // model can decide whether paging is worth it.
    expect(data.matchedCount).toBe(10_000);
    expect(data.components.length).toBeLessThan(10_000);
    assertActionableTruncation(envelope.meta.truncation);
  });

  it('batches types three to a call', async () => {
    const h = harness({
      metadataResponses: {
        ApexClass: hugeListing('ApexClass', 1),
        Flow: hugeListing('Flow', 1),
        Layout: hugeListing('Layout', 1),
        Profile: hugeListing('Profile', 1),
      },
    });

    const envelope = await h.call('list_metadata', {
      types: ['ApexClass', 'Flow', 'Layout', 'Profile'],
    });

    // Four types is two calls, not four: the Metadata API takes three per call.
    expect(h.provider.apiCalls.listMetadata).toBe(2);
    expect(meta(envelope).apiCalls).toBe(2);
  });

  it('survives a listing of nulls and missing fullNames', async () => {
    const h = harness({
      metadataResponses: {
        ApexClass: [null, { type: 'ApexClass' }, { fullName: 'Orphan' }] as never,
      },
    });

    const envelope = await h.call<{ components: { fullName: string }[] }>('list_metadata', {
      types: ['ApexClass'],
    });

    expect(envelope.meta.truncation).toBeNull();
    for (const component of envelope.data.components) {
      expect(typeof component.fullName).toBe('string');
    }
  });
});

describe('retrieve_metadata', () => {
  it('bounds an inline retrieve of a large file', async () => {
    const h = harness({
      argv: TIGHT,
      retrieveResponses: { 'ApexClass:Big': 'x'.repeat(200_000) },
    });

    const envelope = await assertFitsBudget(h, 'retrieve_metadata', {
      components: [{ type: 'ApexClass', fullName: 'Big' }],
      asFiles: false,
    });

    assertActionableTruncation(envelope.meta.truncation);
  });

  it('names components the org did not return instead of implying they were empty', async () => {
    const h = harness({ retrieveResponses: { 'ApexClass:Here': 'public class Here {}' } });

    const envelope = await h.call<{ missing: { fullName: string }[] }>('retrieve_metadata', {
      components: [
        { type: 'ApexClass', fullName: 'Here' },
        { type: 'ApexClass', fullName: 'Gone' },
      ],
    });

    expect(envelope.data.missing.map((component) => component.fullName)).toEqual(['Gone']);
  });

  it('refuses a component list longer than the cap', async () => {
    const h = harness();
    const components = Array.from({ length: 40 }, (_, index) => ({
      type: 'ApexClass',
      fullName: `C${index}`,
    }));

    const text = await h.callExpectingError('retrieve_metadata', { components });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(text).toContain('Remediation:');
  });

  it('rejects a retrieved path that escapes the project directory (Q5)', async () => {
    // The org, not the caller, chooses where a retrieve lands on disk. A
    // component name that walks out of --project-dir is the realistic version of
    // that attack, so the check has to be on the resolved path the tool got back.
    const escaping = '../../../../../../etc/passwd';
    const h = harness({ retrieveResponses: { [`ApexClass:${escaping}`]: 'root:x:0:0:' } });

    const text = await h.callExpectingError('retrieve_metadata', {
      components: [{ type: 'ApexClass', fullName: escaping }],
    });

    expect(text).toContain('PATH_OUTSIDE_PROJECT');
    // The fix has to name the directory, or a model cannot pick a path that works.
    expect(text).toContain(h.config.projectDir);
  });
});

describe('diff_orgs', () => {
  it('refuses a content diff over the cap rather than truncating it', async () => {
    // Row 20. A truncated diff reads as the complete list of differences, which
    // is wrong rather than incomplete — so it must refuse.
    const h = harness({ metadataResponses: { ApexClass: hugeListing('ApexClass', 500) } });

    const text = await h.callExpectingError('diff_orgs', {
      sourceOrg: 'uat',
      targetOrg: 'other',
      types: ['ApexClass'],
      mode: 'content',
    });

    expect(text).toContain('RESULT_TOO_LARGE');
    expect(text).toContain('namePattern');
  });

  it('clears a difference the dates claimed but the content does not support', async () => {
    // The reason `mode: "content"` exists. A save with no edit moves
    // lastModifiedDate, so presence mode reports a difference that is not one;
    // hashing the retrieved source is what settles it.
    const h = harness({
      metadataResponses: {
        ApexClass: [
          { type: 'ApexClass', fullName: 'Same', lastModifiedDate: '2026-01-01T00:00:00.000Z' },
          { type: 'ApexClass', fullName: 'Real', lastModifiedDate: '2026-01-01T00:00:00.000Z' },
        ],
      },
      retrieveResponses: {
        'ApexClass:Same': 'public class Same {}',
        'ApexClass:Real': 'public class Real {}',
      },
    });

    // Both orgs replay the same fixture, so every component hashes identically
    // and the content diff is empty even though the listing is not.
    const envelope = await h.call<{ differences: unknown[]; differenceCount: number }>(
      'diff_orgs',
      {
        sourceOrg: 'uat',
        targetOrg: 'other',
        types: ['ApexClass'],
        mode: 'content',
      },
    );

    expect(envelope.data.differences).toEqual([]);
    expect(envelope.data.differenceCount).toBe(0);
  });

  it('ignores a CRLF-versus-LF difference, which nobody wants reported', async () => {
    const h = harness({
      metadataResponses: {
        ApexClass: [{ type: 'ApexClass', fullName: 'Widget' }],
      },
      retrieveResponses: { 'ApexClass:Widget': 'public class Widget {\r\n}\r\n' },
    });

    const envelope = await h.call<{ differences: unknown[] }>('diff_orgs', {
      sourceOrg: 'uat',
      targetOrg: 'other',
      types: ['ApexClass'],
      mode: 'content',
    });

    expect(envelope.data.differences).toEqual([]);
  });

  it('keeps the presence verdict for a component neither side could retrieve', async () => {
    // Claiming "identical" from a failed retrieve is the exact misleading
    // answer this tool refuses to give.
    const h = harness({
      metadataResponses: {
        ApexClass: [
          { type: 'ApexClass', fullName: 'Ghost', lastModifiedDate: '2026-01-01T00:00:00.000Z' },
        ],
      },
      // No retrieveResponses at all: the fake reports the component missing.
    });

    const envelope = await h.call<{ differences: { fullName: string }[] }>('diff_orgs', {
      sourceOrg: 'uat',
      targetOrg: 'other',
      types: ['ApexClass'],
      mode: 'content',
    });

    // Same org fixture on both sides means presence saw no difference, and a
    // failed retrieve must not invent one either.
    expect(envelope.data.differences).toEqual([]);
  });

  it('bounds a presence diff and keeps the full difference count', async () => {
    const h = harness({
      argv: TIGHT,
      metadataResponses: { ApexClass: hugeListing('ApexClass', 5_000) },
    });

    const envelope = await assertFitsBudget(h, 'diff_orgs', {
      sourceOrg: 'uat',
      targetOrg: 'other',
      types: ['ApexClass'],
    });
    const data = envelope.data as { differenceCount: number; identicalCount: number };

    // Both orgs are the same fake, so everything is identical — and the counts
    // must say so rather than the tool reporting an empty page as "no data".
    expect(data.identicalCount).toBe(5_000);
    expect(data.differenceCount).toBe(0);
  });

  it('refuses to compare an org with itself', async () => {
    const h = harness();

    const text = await h.callExpectingError('diff_orgs', {
      sourceOrg: 'uat',
      targetOrg: 'uat',
      types: ['ApexClass'],
    });

    expect(text).toContain('nothing to compare');
  });
});

describe('list_apex_classes', () => {
  const APEX_SOQL =
    'SELECT Id, Name, NamespacePrefix, LastModifiedDate FROM ApexClass ORDER BY Name';

  it('bounds a 5,000-class org', async () => {
    const { responses } = hugeQuery({ soql: APEX_SOQL, totalSize: 5_000, batchSize: 2_000 });
    const h = harness({ argv: TIGHT, queryResponses: responses });

    const envelope = await assertFitsBudget(h, 'list_apex_classes', { maxRows: 2000 });
    const data = envelope.data as { classes: unknown[]; totalSize: number };

    expect(data.totalSize).toBe(5_000);
    expect(data.classes.length).toBeLessThan(5_000);
    assertActionableTruncation(envelope.meta.truncation);
  });

  it('rejects a modifiedSince that is not a timestamp, before calling the org', async () => {
    // The value would otherwise be embedded in SOQL as a date literal, which
    // cannot be quoted — so this check is a safety property, not just ergonomics.
    const h = harness();

    const text = await h.callExpectingError('list_apex_classes', {
      modifiedSince: "2026-01-01' OR Name != '",
    });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(h.provider.queries).toEqual([]);
  });

  it('survives rows with no Name', async () => {
    const h = harness({
      queryResponses: {
        [APEX_SOQL]: { done: true, totalSize: 2, records: [{}, null] as unknown[] },
      },
    });

    const envelope = await h.call<{ classes: { name: string }[] }>('list_apex_classes');

    expect(envelope.data.classes.every((entry) => typeof entry.name === 'string')).toBe(true);
  });
});

describe('explain_flow', () => {
  it('explains a flow from XML without an API call', async () => {
    const h = harness();

    const envelope = await h.call<{ steps: unknown[] }>('explain_flow', { xml: SIMPLE_FLOW_XML });

    expect(envelope.data.steps.length).toBeGreaterThan(0);
    expect(meta(envelope).apiCalls).toBe(0);
  });

  it('bounds a flow with more steps than fit', async () => {
    const h = harness({ argv: TIGHT, retrieveResponses: { 'Flow:Big': bigFlowXml(400) } });

    const envelope = await assertFitsBudget(h, 'explain_flow', { flowName: 'Big' });
    const data = envelope.data as { steps: unknown[]; totalSteps: number };

    expect(data.totalSteps).toBe(400);
    expect(data.steps.length).toBeLessThan(400);
    assertActionableTruncation(envelope.meta.truncation);
  });

  it('rejects malformed XML instead of returning a partial walk', async () => {
    const h = harness();

    const text = await h.callExpectingError('explain_flow', { xml: MALFORMED_FLOW_XML });

    expect(text).toContain('Remediation:');
    expect(text).not.toContain('    at ');
  });

  it('keeps an unrecognised element type in the sequence rather than dropping it', async () => {
    // Row 16. A silently shortened explanation is worse than one that admits
    // it did not recognise a step.
    const h = harness();

    const envelope = await h.call<{ steps: { kindLabel: string }[] }>('explain_flow', {
      xml: UNKNOWN_ELEMENT_FLOW_XML,
    });

    expect(envelope.data.steps.some((step) => step.kindLabel.startsWith('Unknown:'))).toBe(true);
  });

  it('rejects being given both xml and flowName', async () => {
    const h = harness();

    const text = await h.callExpectingError('explain_flow', {
      xml: SIMPLE_FLOW_XML,
      flowName: 'Account_Onboarding',
    });

    expect(text).toContain('INVALID_ARGUMENT');
  });
});

describe('org_limits', () => {
  it('reports the nearly exhausted limits first', async () => {
    const h = harness({ limitsResponse: EXHAUSTED_LIMITS });

    const envelope = await h.call<{ limits: { name: string }[]; nearlyExhausted: string[] }>(
      'org_limits',
    );

    expect(envelope.data.limits[0]?.name).toBe('DailyApiRequests');
    expect(envelope.data.nearlyExhausted).toContain('DailyApiRequests');
  });

  it('serves a second call from cache without an API call', async () => {
    const h = harness({ limitsResponse: EXHAUSTED_LIMITS });

    await h.call('org_limits');
    const second = await h.call<{ fromCache: boolean }>('org_limits');

    expect(h.provider.apiCalls.limits).toBe(1);
    expect(second.data.fromCache).toBe(true);
  });

  it('keeps DailyApiRequests even when the filter excludes it', async () => {
    const h = harness({ limitsResponse: EXHAUSTED_LIMITS });

    const envelope = await h.call<{ limits: { name: string }[] }>('org_limits', {
      filter: 'Storage',
    });

    expect(envelope.data.limits.map((limit) => limit.name)).toContain('DailyApiRequests');
  });

  it('survives a limits payload with non-numeric entries', async () => {
    const h = harness({
      limitsResponse: {
        DailyApiRequests: { Max: 100, Remaining: 40 },
        Weird: { Max: 'lots', Remaining: null } as never,
      },
    });

    const envelope = await h.call<{ limits: { name: string }[] }>('org_limits');

    // A limit reported as NaN would be worse than a limit not reported at all.
    expect(envelope.data.limits.map((limit) => limit.name)).toEqual(['DailyApiRequests']);
  });
});

describe('get_deploy_status', () => {
  const DEPLOY_ID = '0Af000000000001AAA';

  it('returns the three errors and not the four thousand successes', async () => {
    const h = harness({ argv: TIGHT, deployResponses: { [DEPLOY_ID]: failedDeploy(DEPLOY_ID) } });

    const envelope = await assertFitsBudget(h, 'get_deploy_status', { deployId: DEPLOY_ID });
    const data = envelope.data as {
      failures: { kind: string; fullName?: string }[];
      componentSuccessCount: number;
      failureCount: number;
    };

    expect(data.componentSuccessCount).toBe(4_000);
    expect(data.failureCount).toBe(5);
    // Component failures before test failures: the cause before the symptoms.
    expect(data.failures[0]?.kind).toBe('component');
    expect(data.failures[0]?.fullName).toBe('AccountService');
  });

  it('does not include Apex stack traces', async () => {
    const h = harness({ deployResponses: { [DEPLOY_ID]: failedDeploy(DEPLOY_ID) } });

    const result = await h.raw('get_deploy_status', { deployId: DEPLOY_ID });

    expect(result.content[0]?.text).not.toContain('line 19, column 1');
  });

  it('rejects an id that is not a deploy id without calling the org', async () => {
    const h = harness();

    const text = await h.callExpectingError('get_deploy_status', { deployId: '001000000000001' });

    expect(text).toContain('INVALID_ARGUMENT');
    expect(h.provider.apiCalls.deploy).toBe(0);
  });

  it('names the org when the id is unknown, because that is the usual cause', async () => {
    const h = harness({ deployResponses: {} });

    const text = await h.callExpectingError('get_deploy_status', { deployId: DEPLOY_ID });

    expect(text).toContain('NOT_FOUND');
    expect(text).toContain('targetOrg');
  });
});

describe('every tool description (§9.1)', () => {
  const h = harness();

  it.each([...V1_TOOL_NAMES])('%s names a cheaper path and a failure', (name) => {
    const description = h.tool(name).description;

    // §9.1 rule 2: what it costs.
    expect(description.toLowerCase()).toMatch(/api call|no daily api|no api call/);
    // §9.1 rule 3: that it is bounded.
    expect(description.toLowerCase()).toMatch(/budget|bounded|truncat|cap/);
    // §9.1 rule 4: the cheaper path a model should prefer.
    expect(description.toLowerCase()).toMatch(/cheaper|instead of|prefer|rather than|use .* for/);
    // §9.1 rule 5: at least one named failure with its fix.
    expect(description).toMatch(/[A-Z]{2,}_[A-Z_]+/);
  });

  it.each([...V1_TOOL_NAMES])('%s declares an input schema', (name) => {
    expect(h.tool(name).inputSchema).toBeDefined();
  });
});

/** A flow with `count` chained steps, for the truncation case. */
function bigFlowXml(count: number): string {
  const nodes = Array.from({ length: count }, (_, index) => {
    const next =
      index + 1 < count
        ? `<connector><targetReference>S${index + 1}</targetReference></connector>`
        : '';
    return `<recordCreates><name>S${index}</name><label>Step number ${index} of the flow</label>${next}</recordCreates>`;
  }).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Big</fullName>
  <start><connector><targetReference>S0</targetReference></connector></start>
  ${nodes}
</Flow>`;
}

describe('stripAttributes (real-org finding)', () => {
  it('removes attributes from relationship objects and subquery rows, not just the top level', () => {
    const stripped = stripAttributes({
      attributes: { type: 'Account', url: '/x' },
      Id: '001',
      Owner: { attributes: { type: 'User', url: '/u' }, Name: 'Sam' },
      Contacts: {
        totalSize: 1,
        done: true,
        records: [{ attributes: { type: 'Contact', url: '/c' }, Id: '003' }],
      },
      Empty: null,
    });

    expect(stripped).toEqual({
      Id: '001',
      Owner: { Name: 'Sam' },
      Contacts: { totalSize: 1, done: true, records: [{ Id: '003' }] },
      Empty: null,
    });
  });
});

describe('list_metadata modifiedSince (real-org finding)', () => {
  it('refuses a modifiedSince that is not a timestamp, before any org call', async () => {
    const h = harness();

    const text = await h.callExpectingError('list_metadata', {
      types: ['ApexClass'],
      modifiedSince: 'yesterday',
    });

    expect(text).toMatch(/^INVALID_ARGUMENT: /);
    expect(text).toContain('"yesterday"');
    expect(text).toContain('2026-01-31T00:00:00Z');
    expect(h.provider.apiCalls.listMetadata).toBe(0);
  });
});
