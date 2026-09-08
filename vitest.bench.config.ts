import { defineConfig } from 'vitest/config';

/**
 * The benchmark run, kept out of the CI gate (DESIGN.md §14).
 *
 * A separate config rather than a flag on the main one, because the benchmarks
 * are excluded from `include` there on purpose: a CLI path filter is matched
 * *against* `include`, so `vitest run test/bench` under the main config would
 * silently find nothing.
 *
 * `vitest bench` is not used. Vitest 5.0.0 no longer exports the `bench` API —
 * the scaffolded `"bench": "vitest bench --run"` script and the `benchmark`
 * config block it needed were both dead on arrival, and are gone. These
 * benchmarks are ordinary tests that time what they measure with
 * `performance.now`, print the numbers, and assert only on correctness. Timings
 * are reported, never asserted: a benchmark that fails on a slow machine is a
 * flaky test, not a measurement.
 */
export default defineConfig({
  test: {
    include: ['test/bench/**/*.test.ts'],
    environment: 'node',
    // The measurements are the output; swallowing stdout would defeat the point.
    silent: false,
  },
});
