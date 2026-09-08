import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `test/bench` is deliberately absent: DESIGN.md §14 keeps the benchmarks
    // out of the CI gate. They run with `npm run bench`, against
    // `vitest.bench.config.ts`.
    include: ['test/unit/**/*.test.ts', 'test/integration/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**'],
      exclude: [
        // Entry points are flag parsing plus a call into `buildServer`. The
        // logic they carry — the flag translation — is unit-tested directly in
        // `commandFlags.test.ts`.
        'src/bin/**',
        'src/commands/**',
        'src/index.ts',
        // The two thin transport adapters. Everything they *decide* lives in
        // `transports/httpRouting.ts` and `transports/sessions.ts`, which are
        // pure, are covered, and are deliberately NOT excluded — and both files
        // below are additionally exercised end to end by
        // `test/integration/http.test.ts` over a real loopback socket.
        'src/transports/stdio.ts',
        'src/transports/http.ts',
        'src/transports/index.ts',
        // The only file that talks to @salesforce/core. It is deliberately thin:
        // every decision it makes lives in `orgResolution.ts` and
        // `orgIdentity.ts`, both at 100%. Covering the wiring itself would mean
        // a live org or a mock of the CLI auth store, and DESIGN.md §14 forbids
        // the first and the OrgProvider seam exists to avoid the second.
        'src/salesforce/salesforceOrgProvider.ts',
      ],
      thresholds: { lines: 85, functions: 85, branches: 85, statements: 85 },
    },
  },
});
