# reduce-install-cost

## Why

The first thing a new user experiences is a timeout. A client configured the way the README
documents — `npx -y sf-mcp-server` — spends its first launch installing the dependency tree,
and the MCP SDK's default request timeout is 60 seconds. Measured cold launches on Windows,
each from an empty npm cache: 50.9 s, 58.2 s, 66.6 s, 79.6 s, 115.4 s. The published 0.1.3
took 115.4 s. So the documented install times out on the first attempt often enough that the
README already warns about it and tells people to warm the cache or install globally
(finding 18 in `docs/USER-TESTING.md`).

That is a workaround in the README standing in for a fix in the package.

Removing the unused `jsforce` dependency (2026-09-19) already took the runtime tree from 484
packages and 150 MB to 435 and 92 MB. What remains is deliberate: every package left is
reachable from a dependency this server actually imports.

## What Changes

Measured with `npm ls --omit=dev --all`, counting what each direct dependency brings that no
other direct dependency needs:

| Direct dependency                    | Packages in its tree | Exclusive to it |
| ------------------------------------ | -------------------- | --------------- |
| `@salesforce/core`                   | 117                  | 101             |
| `@salesforce/sf-plugins-core`        | 110                  | 101             |
| `@salesforce/source-deploy-retrieve` | 65                   | 53              |
| `@salesforce/apex-node`              | 47                   | 39              |
| `@modelcontextprotocol/sdk`          | 34                   | 30              |
| `fast-xml-parser`                    | 8                    | 7               |
| `zod`                                | 1                    | 0               |

352 unique packages in total.

`@salesforce/sf-plugins-core` is 101 of them — 29% of the install — and exists for one
reason: the `sf mcp start` front door. Its exclusive tree is the `@inquirer/*` interactive
prompt stack, which an MCP server speaking JSON-RPC on stdio can never use; a prompt written
to stdout would corrupt the protocol. `@oclif/core`, which is what the plugin contract
actually requires, is 37 of those 110.

So the proposal is to build the `sf` plugin command on `@oclif/core` directly and drop
`@salesforce/sf-plugins-core`, which removes roughly 64 packages from every install,
including every npx launch, while keeping one package and both front doors.

## Capabilities

### Modified Capabilities

- `release-packaging`: what the published artifact depends on, and the floor under first-launch
  cost.

## Impact

- `package.json` — one runtime dependency replaced by a lighter one.
- `src/commands/mcp/start.ts` — the command class and its flag definitions.
- `test/` — the `sf mcp start` contract (flags, `--json`, exit codes) has to be asserted
  without `SfCommand` doing it.
- `docs/DESIGN.md` §12 and the README's first-launch section, which carry the numbers.
