## 1. Pin the contract before changing anything

- [ ] 1.1 Capture the current `sf mcp start` behaviour as tests: every flag, `--help`, `--json`,
      the exit code for a bad flag combination, and "the JSON-RPC response is the only thing on
      stdout"; verify they pass against the current `SfCommand` implementation
- [ ] 1.2 Record what `SfCommand` contributes that a bare `@oclif/core` `Command` does not,
      naming each behaviour a test now covers

## 2. Swap the base class

- [ ] 2.1 Reimplement `src/commands/mcp/start.ts` on `@oclif/core`, keeping flag names, types
      and defaults identical; verify the tests from 1.1 pass unchanged
- [ ] 2.2 Replace `@salesforce/sf-plugins-core` with `@oclif/core` in `package.json`, pinned;
      verify `npm ls --omit=dev --all` and report the new package count
- [ ] 2.3 Drive `sf mcp start` through the real CLI against an org (`sf plugins link .`), with
      and without `--json`; verify the handshake and that stdout carries nothing else
- [ ] 2.4 Abandon and record the reason if any behaviour from 1.1 cannot be reproduced without
      reimplementing a meaningful part of `SfCommand`

## 3. Measure honestly

- [ ] 3.1 Three cold `npx` launches from an empty npm cache before the swap and three after,
      each through the MCP SDK's stdio client; report both sets with their spread
- [ ] 3.2 State plainly whether the difference is larger than the spread; if it is not, say so
      in the README and in `docs/USER-TESTING.md` rather than implying a speedup
- [ ] 3.3 Update `docs/DESIGN.md` §12 (dependency table and runtime dependency count), the
      README's first-launch section, and finding 18 with the measured numbers

## 4. Finish

- [ ] 4.1 Run `npm run check` and report the actual test count
- [ ] 4.2 Confirm `scripts/pack-check.mjs` still reports only the allowed files
