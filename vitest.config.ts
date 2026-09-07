import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    benchmark: { include: ['test/bench/**/*.bench.ts'] },
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**'],
      exclude: [
        // Entry points are flag parsing plus a call into `buildServer`, and the
        // transports are thin SDK adapters. The logic they carry — the flag
        // translation — is unit-tested directly in `commandFlags.test.ts`.
        'src/bin/**',
        'src/commands/**',
        'src/transports/**',
        'src/index.ts',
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
