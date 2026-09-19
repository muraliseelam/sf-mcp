# Contributing

## Getting set up

```bash
npm install
npm run check    # lint + format + typecheck + test + build — this is what CI runs
```

Node 22.19 or later, for the server and the tooling alike: the Salesforce client's HTTP layer (undici 8, reached through `@jsforce/jsforce-node`) declares that floor, and CI proves it by starting the built server on exactly 22.19.0. `npm run build` emits `dist/`; `node dist/bin/sf-mcp.js --help` is the
quickest way to confirm a change did not break the entry point.

## Where code goes

| Layer                                                   | Rule                                                                                                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/context/`, `src/soql/`, `src/flow/`, `src/safety/` | Pure. No network, no `process`, no clock — time and randomness arrive as arguments.                                                                        |
| `src/salesforce/`                                       | `orgResolution.ts` and `orgIdentity.ts` hold the _decisions_ and are pure. `salesforceOrgProvider.ts` is the only file that may import `@salesforce/core`. |
| `src/server/`                                           | Server construction and tool registration. `buildServer` has no side effects.                                                                              |
| `src/bin/`, `src/commands/`                             | Flag parsing and a call into `buildServer`. No logic; a second parser would be a second set of defaults.                                                   |

Everything above `OrgProvider` is unit-testable with no network. `OrgProvider` is the single
seam tests substitute — there is deliberately no second escape hatch.

## Non-negotiables

Enforced by `eslint.config.js` and `tsconfig.json` rather than by review:

- TypeScript `strict`, plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- No `any` and no `@ts-expect-error` without an adjacent comment justifying it.
- No bare `catch {}`. Bind the error and either handle it or throw an `SfMcpError`. There is
  exactly **one** sanctioned swallow in the codebase — the telemetry send path, DESIGN.md
  §11 row 22 — and it carries a comment saying so.
- No `console` outside `src/bin/` and `src/commands/`, and never to stdout: stdout is the
  MCP stream and anything written there corrupts the protocol.
- No new runtime dependency without a justification in the PR. Every current one is listed
  in DESIGN.md §12 with its weekly download count and the reason it earns its place.

Four product rules that are easy to break by accident:

- **Every `SfMcpError` needs an actionable `remediation`** — a literal command or edit. It
  reaches a model inside the tool result; "check your configuration" is a bug.
- **Never fall back from an explicit `targetOrg` to the default org.** A typo'd alias is an
  error. The default is routinely production.
- **Fail closed on org identity.** If the `Organization` query fails, the org is production.
- **Refuse rather than mislead.** When truncating would produce a _misleading_ answer rather
  than an incomplete one — a partial diff, a partial flow listing — refuse and say why.
  DESIGN.md §11 row 20 is the general statement of this.

## Tests

```bash
npm run test
npm run test:coverage   # 85% floor, enforced in CI
```

- No test touches the network or a live org. Substitute `fakeOrgProvider` from
  `test/fixtures/`, and inject clocks, ids and `fetch` rather than reaching for globals.
- The response-budget invariant has a **property test**, not example tests. It is the rule
  the whole design rests on; if you change `BudgetedWriter`, that test is the specification.
- The SOQL guard has an **adversarial corpus** run as a table test. Adding a rejection rule
  means adding rows for both what it must refuse and what it must still accept — a guard
  that rejects `WHERE Name = 'Update the contract'` is broken.
- The failure table in DESIGN.md §11 is the contract. Every row gets a test, and the test
  names its row number.

## Milestones

DESIGN.md §15 lists them. Each is a reviewable increment ending in a conventional commit
and a green CI run. Milestone 1 (scaffold) is complete; tool logic lands in 4–6.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), semantic-release compatible:

```
feat: add cursor-based paging to soql_query
fix: count the array delimiters in the response budget
docs: record the measured bytes-per-token ratio
```

Breaking changes take a `!` and a `BREAKING CHANGE:` footer. Changing a tool description is
a **user-visible change**, not a docs change: the description is the API a model sees at
decision time (§9.1).

**Never begin a body line with the words "breaking change".** The parser matches its note
keywords case-insensitively and at the start of a line, so ordinary prose that happens to
wrap onto a line starting "breaking change…" is read as the footer and releases a new
version accordingly. That is how the first automated release computed 1.0.0 from a `ci:`
commit. CI checks every commit in a pull request for it.

## Pull requests

Small and reviewable beats complete. Say what a reviewer should look at first and what you
deliberately left out. If you hit an ambiguous product decision, open an issue and ask —
the answer is usually cheap and the rework is not.
