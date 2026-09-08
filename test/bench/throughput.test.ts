/**
 * How long the bounded answer takes to build. DESIGN.md §14, §7.5.
 *
 * `report.test.ts` measures *how much* comes back; this measures *what it cost*
 * to work that out. The scenarios are the hostile-scale ones the design is
 * written against, because the interesting question is not "is it fast" but
 * "does enforcing the bound become the cost".
 *
 * **Timings are printed, never asserted.** A benchmark that fails on a slow
 * machine is a flaky test rather than a measurement, so every `expect` below is
 * about correctness — that the diff found the right components, that the page
 * came back — and the numbers are output.
 *
 * Nothing here contacts an org or the network; the Salesforce layer is the same
 * fake the suite uses, so the numbers are about this code.
 */

import { describe, expect, it } from 'vitest';

import { BudgetedWriter, estimateTokensOfJson } from '../../src/context/budget.js';
import { rankFields, summarizeObject } from '../../src/salesforce/describe.js';
import { diffPresence, toComponentSummaries } from '../../src/salesforce/metadata.js';
import { harness } from '../fixtures/harness.js';
import { failedDeploy, hugeDescribe, hugeListing, hugeQuery } from '../fixtures/orgFixtures.js';

const ACCOUNT_SOQL = 'SELECT Id, Name, Description FROM Account';

interface Timing {
  what: string;
  scale: string;
  iterations: number;
  msPerOp: number;
  opsPerSecond: number;
}

const timings: Timing[] = [];

/**
 * Times `run` over `iterations`, after a warm-up that is discarded.
 *
 * The warm-up matters on a JIT: the first run of a function measures
 * compilation, and quoting that in a README would be quoting the wrong thing.
 */
async function time(
  what: string,
  scale: string,
  iterations: number,
  // `unknown` alone: it already covers a returned promise, and awaiting a
  // non-promise is a no-op, so the loop below works for both shapes.
  run: () => unknown,
): Promise<void> {
  const warmups = Math.max(1, Math.floor(iterations / 10));
  for (let index = 0; index < warmups; index += 1) await run();

  const startedAt = performance.now();
  for (let index = 0; index < iterations; index += 1) await run();
  const elapsed = performance.now() - startedAt;

  timings.push({
    what,
    scale,
    iterations,
    msPerOp: elapsed / iterations,
    opsPerSecond: (iterations / elapsed) * 1_000,
  });
}

function report(): void {
  const round = (value: number, places: number): string => value.toFixed(value >= 100 ? 0 : places);

  console.log(
    [
      '',
      '| Operation | Scale | ms/op | ops/sec | iterations |',
      '| --------- | ----- | ----- | ------- | ---------- |',
      ...timings.map(
        (entry) =>
          `| ${entry.what} | ${entry.scale} | ${round(entry.msPerOp, 3)} | ${round(entry.opsPerSecond, 1)} | ${entry.iterations} |`,
      ),
      '',
      `node ${process.version} · ${process.platform} ${process.arch}`,
      '',
    ].join('\n'),
  );
}

describe('throughput (the README quotes these)', () => {
  it('ranks a 900-field describe', async () => {
    const describe900 = hugeDescribe(900);
    const fields = describe900.fields ?? [];

    await time('rank fields (§7.4)', '900 fields', 500, () => rankFields(fields));
    await time('summarise an object', '900 fields', 500, () => summarizeObject(describe900));

    expect(rankFields(fields)[0]?.name).toBe('Id');
  });

  it('diffs 10,000 components against 9,500, in one pass over the union', async () => {
    // The rule this measures is "no code path may iterate components inside a
    // loop over components" (§7.5). A quadratic implementation over 10,000
    // components is 100,000,000 comparisons and would not finish here.
    const source = toComponentSummaries(hugeListing('ApexClass', 10_000));
    const target = toComponentSummaries(hugeListing('ApexClass', 10_000).slice(0, 9_500));

    await time('presence diff (§7.5)', '10,000 x 9,500', 20, () => diffPresence(source, target));

    const diff = diffPresence(source, target);
    expect(diff.differences).toHaveLength(500);
    expect(diff.identicalCount).toBe(9_500);
  });

  it('fills a 6,000-token page out of 5,000 candidate rows', async () => {
    const rows = Array.from({ length: 5_000 }, (_, index) => ({
      Id: `001${String(index).padStart(15, '0')}`,
      Name: `Account ${index}`,
      Description: 'x'.repeat(200),
    }));

    const fill = (): number => {
      const writer = new BudgetedWriter<(typeof rows)[number]>({
        maxTokens: 6_000,
        reserveTokens: 200,
      });
      for (const row of rows) {
        if (!writer.tryPush(row)) break;
      }
      return writer.returned;
    };

    await time('BudgetedWriter fill (§7.1)', '6,000-token page', 2_000, fill);
    await time('token estimate', '~100 KB payload', 2_000, () =>
      estimateTokensOfJson(JSON.stringify(rows.slice(0, 400))),
    );

    // The writer stops early, which is the whole point: it does not serialise
    // 5,000 rows to discover that 70 fit.
    expect(fill()).toBeGreaterThan(0);
    expect(fill()).toBeLessThan(rows.length);
  });

  it('answers one bounded page end to end, through the whole runtime', async () => {
    // The number that matters most: argument validation, org resolution, the
    // pager, the budget writer, cursor issue and the final fit-proof.
    const { responses } = hugeQuery({ soql: ACCOUNT_SOQL, padBytes: 400 });

    await time('soql_query, end to end', '50,000 rows offered', 100, async () => {
      const h = harness({ queryResponses: responses });
      return h.raw('soql_query', { soql: ACCOUNT_SOQL, maxRows: 2_000 });
    });

    await time('describe_object, end to end', '900 fields offered', 200, async () => {
      const h = harness({ describeResponses: { Account: hugeDescribe(900) } });
      return h.raw('describe_object', { object: 'Account' });
    });

    await time('list_metadata, end to end', '10,000 components offered', 100, async () => {
      const h = harness({ metadataResponses: { ApexClass: hugeListing('ApexClass', 10_000) } });
      return h.raw('list_metadata', { types: ['ApexClass'] });
    });

    await time('get_deploy_status, end to end', '4,000 successes offered', 200, async () => {
      const h = harness({ deployResponses: { '0Af000000000001AAA': failedDeploy() } });
      return h.raw('get_deploy_status', { deployId: '0Af000000000001AAA' });
    });

    const h = harness({ queryResponses: responses });
    const result = await h.raw('soql_query', { soql: ACCOUNT_SOQL, maxRows: 2_000 });
    expect(result.isError).not.toBe(true);

    report();
  });
});
