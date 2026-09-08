/**
 * Building a **validation-only** deploy request. DESIGN.md §8.1, §9.2.
 *
 * `deploy_validate` must not be able to become a real deploy. That is enforced
 * here, by type rather than by care:
 *
 *   readonly checkOnly: true;
 *
 * is the literal type `true`, not `boolean`. No expression anywhere in this
 * codebase can produce a {@link ValidationDeployOptions} with `checkOnly:
 * false`, because no value of type `false` is assignable to `true`. There is
 * also no `deploy` member on `OrgWriteConnection` — only `validateDeploy` — so
 * there is nothing to pass a mutated options object *to*.
 *
 * A comment saying "please don't set this to false" would have been the
 * alternative, and comments do not fail builds.
 *
 * Pure. The filesystem walk and the Metadata API call live in the provider.
 */

import { SfMcpError } from '../errors.js';

export const DEPLOY_TEST_LEVELS = [
  'NoTestRun',
  'RunSpecifiedTests',
  'RunLocalTests',
  'RunAllTestsInOrg',
] as const;

export type DeployTestLevel = (typeof DEPLOY_TEST_LEVELS)[number];

/** The default. Named rather than inlined so the description and the code agree. */
export const DEFAULT_DEPLOY_TEST_LEVEL: DeployTestLevel = 'NoTestRun';

/**
 * Test classes per `RunSpecifiedTests` request.
 *
 * The Metadata API itself has no documented cap, but a request naming hundreds
 * of classes is a `RunLocalTests` in disguise and takes the deploy lock for as
 * long; making the caller say so is better than letting it happen by accident.
 */
export const MAX_SPECIFIED_TESTS = 100;

/** Components a caller may use to narrow one validation. */
export const MAX_DEPLOY_FILTER_COMPONENTS = 100;

/**
 * Metadata API options for a validation, and only for a validation.
 *
 * Every member is `readonly` and every safety-relevant one is a literal, so the
 * shape *is* the guarantee:
 *
 * - `checkOnly: true` — the org never persists anything from this request.
 * - `rollbackOnError: true` — belt and braces; a check-only deploy has nothing
 *   to roll back, but a request that said otherwise would be a lie about intent.
 * - `purgeOnDelete: false` — this server performs no destructive changes at all
 *   (§2), and stating it keeps that true if a destructive path is ever added.
 * - `ignoreWarnings: false` — a warning the caller never sees is a warning that
 *   becomes an error on the real deploy.
 */
export interface ValidationDeployOptions {
  readonly checkOnly: true;
  readonly rollbackOnError: true;
  readonly purgeOnDelete: false;
  readonly ignoreWarnings: false;
  readonly singlePackage: true;
  readonly testLevel: DeployTestLevel;
  /** Only ever populated for `RunSpecifiedTests`. */
  readonly runTests: readonly string[];
}

export interface ValidationRequestInput {
  testLevel?: DeployTestLevel | undefined;
  runTests?: readonly string[] | undefined;
}

/**
 * Builds the options for one validation.
 *
 * @throws SfMcpError `INVALID_ARGUMENT` when `testLevel` and `runTests`
 *         contradict each other. Salesforce's own behaviour here is to silently
 *         ignore the mismatch, which means a caller who asked for two specific
 *         tests and got a full org run would have no way to tell.
 */
export function validationDeployOptions(input: ValidationRequestInput): ValidationDeployOptions {
  const testLevel = input.testLevel ?? DEFAULT_DEPLOY_TEST_LEVEL;
  const runTests = normalizeNames(input.runTests);

  if (testLevel === 'RunSpecifiedTests' && runTests.length === 0) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      'testLevel "RunSpecifiedTests" needs runTests to name at least one Apex test class, and none were given.',
      'Pass runTests with the test class names, for example runTests: ["AccountServiceTest"]. To run no tests at all use testLevel "NoTestRun"; to run every local test use "RunLocalTests".',
    );
  }
  if (testLevel !== 'RunSpecifiedTests' && runTests.length > 0) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      `runTests names ${runTests.length} test class(es) but testLevel is "${testLevel}", which ignores them — so the deploy would run a different set of tests than you asked for.`,
      'Pass testLevel "RunSpecifiedTests" to run exactly those classes, or drop runTests.',
    );
  }
  if (runTests.length > MAX_SPECIFIED_TESTS) {
    throw new SfMcpError(
      'INVALID_ARGUMENT',
      `runTests names ${runTests.length} test classes, above the limit of ${MAX_SPECIFIED_TESTS} this server accepts. A request that large takes the deploy lock for as long as a full local test run.`,
      `Name at most ${MAX_SPECIFIED_TESTS} classes, or pass testLevel "RunLocalTests" if a full run is what you meant.`,
    );
  }

  return {
    checkOnly: true,
    rollbackOnError: true,
    purgeOnDelete: false,
    ignoreWarnings: false,
    singlePackage: true,
    testLevel,
    runTests,
  };
}

/**
 * One line describing what a validation will do, for the response and the logs.
 *
 * Says "validate" rather than "deploy" every time: the word a model repeats
 * back to a user is part of whether the user understands what happened.
 */
export function describeValidation(input: {
  sourcePath: string;
  componentCount: number;
  options: ValidationDeployOptions;
}): string {
  const tests =
    input.options.testLevel === 'RunSpecifiedTests'
      ? `running ${input.options.runTests.length} specified test class(es)`
      : input.options.testLevel === 'NoTestRun'
        ? 'running no tests'
        : `test level ${input.options.testLevel}`;
  return `Validate ${input.componentCount} component(s) from ${input.sourcePath} without deploying them, ${tests}.`;
}

/** Trims, drops blanks, de-duplicates, and keeps the caller's order. */
export function normalizeNames(names: readonly string[] | undefined): readonly string[] {
  if (names === undefined) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    kept.push(name);
  }
  return kept;
}
