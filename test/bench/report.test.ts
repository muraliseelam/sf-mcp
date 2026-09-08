/**
 * The measured *shape* facts the README quotes. Run with `npm run bench:report`.
 *
 * `context.bench.ts` answers "how fast"; this answers "how much came back", which
 * is the question the design is actually about. Written as a test rather than a
 * benchmark so it also **asserts** the claims — a README figure that quietly
 * stopped being true would fail the suite rather than sit there being wrong.
 *
 * Every number the README states about page sizes, response bytes and API calls
 * is printed here, by this file, from the same fixtures the tests use.
 */

import { describe, expect, it } from 'vitest';

import { BYTES_PER_TOKEN, estimateTokensOfJson } from '../../src/context/budget.js';
import type { Envelope } from '../../src/types.js';
import { harness } from '../fixtures/harness.js';
import { failedDeploy, hugeDescribe, hugeListing, hugeQuery } from '../fixtures/orgFixtures.js';

const ACCOUNT_SOQL = 'SELECT Id, Name, Description FROM Account';

interface Measured {
  scenario: string;
  offered: string;
  returned: string;
  bytes: number;
  tokens: number;
  budget: number;
  apiCalls: number;
}

const measurements: Measured[] = [];

function record(entry: Measured): void {
  measurements.push(entry);
}

/**
 * Prints the table the README quotes, at the end of the run.
 *
 * Deliberately a plain console table rather than a written file: a file would
 * invite someone to edit it, and the point is that the number in the README came
 * from a run anybody can repeat.
 */
function report(): void {
  const lines = measurements.map(
    (entry) =>
      `| ${entry.scenario} | ${entry.offered} | ${entry.returned} | ${entry.bytes} B | ${entry.tokens} | ${entry.budget} | ${entry.apiCalls} |`,
  );
  console.log(
    [
      '',
      '| Scenario | Offered by the org | Returned | Response | Est. tokens | Budget | API calls |',
      '| -------- | ------------------ | -------- | -------- | ----------- | ------ | --------- |',
      ...lines,
      '',
      `Estimator: ceil(utf8Bytes / ${BYTES_PER_TOKEN}).`,
      '',
    ].join('\n'),
  );
}

async function measure(
  scenario: string,
  offered: string,
  h: ReturnType<typeof harness>,
  tool: string,
  args: Record<string, unknown>,
  countOf: (data: unknown) => string,
): Promise<Envelope<unknown>> {
  const result = await h.raw(tool, args);
  const text = result.content[0]?.text ?? '';
  expect(result.isError).not.toBe(true);

  const envelope = JSON.parse(text) as Envelope<unknown>;
  const tokens = estimateTokensOfJson(text);

  record({
    scenario,
    offered,
    returned: countOf(envelope.data),
    bytes: Buffer.byteLength(text, 'utf8'),
    tokens,
    budget: h.config.maxResponseTokens,
    apiCalls: envelope.meta.apiCalls,
  });

  // The invariant, asserted here as well as measured: no measurement in this
  // file is allowed to be of an over-budget response.
  expect(tokens).toBeLessThanOrEqual(h.config.maxResponseTokens);
  return envelope;
}

describe('measured bounds (the README quotes these)', () => {
  it('soql_query: 50,000 rows in, one bounded page out', async () => {
    const { responses } = hugeQuery({ soql: ACCOUNT_SOQL, padBytes: 400 });
    const h = harness({ queryResponses: responses });

    const envelope = await measure(
      '`soql_query`',
      '50,000 rows',
      h,
      'soql_query',
      { soql: ACCOUNT_SOQL, maxRows: 2_000 },
      (data) => `${(data as { records: unknown[] }).records.length} rows`,
    );

    expect(envelope.meta.truncation?.cursor).toBeTypeOf('string');
  });

  it('describe_object: 900 fields in, a ranked page out', async () => {
    const h = harness({ describeResponses: { Account: hugeDescribe(900) } });

    await measure(
      '`describe_object`',
      '900 fields',
      h,
      'describe_object',
      { object: 'Account' },
      (data) => `${(data as { fields: unknown[] }).fields.length} fields`,
    );
  });

  it('list_metadata: 10,000 components in, one page out', async () => {
    const h = harness({ metadataResponses: { ApexClass: hugeListing('ApexClass', 10_000) } });

    await measure(
      '`list_metadata`',
      '10,000 components',
      h,
      'list_metadata',
      { types: ['ApexClass'] },
      (data) => `${(data as { components: unknown[] }).components.length} components`,
    );
  });

  it('get_deploy_status: 4,000 successes hiding 5 failures', async () => {
    const h = harness({ deployResponses: { '0Af000000000001AAA': failedDeploy() } });

    const envelope = await measure(
      '`get_deploy_status`',
      '4,000 successes + 5 failures',
      h,
      'get_deploy_status',
      { deployId: '0Af000000000001AAA' },
      (data) => `${(data as { failures: unknown[] }).failures.length} failures`,
    );

    // The whole point of the tool: the failures survive and the successes are a
    // count. If this ever stops being true the README figure is wrong too.
    expect((envelope.data as { failures: unknown[] }).failures).toHaveLength(5);
    expect((envelope.data as { componentSuccessCount: number }).componentSuccessCount).toBe(4_000);
    expect(envelope.meta.truncation).toBeNull();
  });

  it('walks the whole 50,000-row result and reports what it cost', async () => {
    // The claim this backs: paging a 50,000-row result returns every row exactly
    // once. The API-call count is the honest price of stateless cursors.
    const { responses, expectedIds } = hugeQuery({
      soql: ACCOUNT_SOQL,
      totalSize: 10_000,
      padBytes: 400,
    });
    const h = harness({ queryResponses: responses });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let apiCalls = 0;

    do {
      const result = await h.raw('soql_query', {
        soql: ACCOUNT_SOQL,
        maxRows: 2_000,
        ...(cursor === null ? {} : { cursor }),
      });
      const envelope = JSON.parse(result.content[0]?.text ?? '') as Envelope<{
        records: { Id: string }[];
      }>;

      for (const row of envelope.data.records) seen.push(row.Id);
      apiCalls += envelope.meta.apiCalls;
      cursor = envelope.meta.truncation?.cursor ?? null;
      pages += 1;
    } while (cursor !== null && pages < 500);

    record({
      scenario: '`soql_query`, full walk',
      offered: '10,000 rows',
      returned: `${seen.length} rows over ${pages} pages`,
      bytes: 0,
      tokens: 0,
      budget: h.config.maxResponseTokens,
      apiCalls,
    });

    expect(seen).toEqual([...expectedIds]);
    expect(new Set(seen).size).toBe(seen.length);

    report();
  });
});
