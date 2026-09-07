import { defineConfig } from 'tsup';

/**
 * Three entry points, one bundle graph:
 *
 *  - `index`             the library surface, for anyone embedding `buildServer`
 *  - `bin/sf-mcp`        the `npx sf-mcp` front door
 *  - `commands/mcp/start` the `sf mcp start` front door, discovered by oclif at
 *                        `./dist/commands` (see the `oclif` block in package.json)
 *
 * The oclif command must land at a stable path on disk rather than inside a
 * single bundled file, because oclif discovers commands by walking that
 * directory. That is the whole reason this is a multi-entry build.
 */
export default defineConfig({
  entry: ['src/index.ts', 'src/bin/sf-mcp.ts', 'src/commands/mcp/start.ts'],
  outDir: 'dist',
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  splitting: false,
  sourcemap: true,
  clean: true,
  dts: { entry: 'src/index.ts' },
  // Salesforce packages read files relative to their own install location and
  // do not survive bundling; keep every runtime dependency external.
  skipNodeModulesBundle: true,
});
