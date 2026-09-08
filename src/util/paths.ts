/**
 * Confinement for `sourcePath`-style arguments. DESIGN.md §16 Q5.
 *
 * Decision recorded: paths are confined to `--project-dir` (defaulting to the
 * process working directory) and traversal outside it is rejected. The server
 * runs with the user's own filesystem rights, so an unconfined path argument
 * would let a model read or write anywhere the user can — which is a much larger
 * grant than "let an agent look at my Salesforce org".
 *
 * Pure: takes the root and the candidate as arguments and touches no `process`
 * and no filesystem, so every rule below is a unit test rather than a temp dir.
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';

import { SfMcpError } from '../errors.js';

/**
 * Resolves `candidate` against `projectDir` and proves the result stays inside.
 *
 * The check is done on the **resolved** path, not on the input text: rejecting
 * inputs that merely contain `..` would both miss `/etc/passwd` and reject the
 * legitimate `src/../src/classes`. Resolution first, containment second.
 *
 * @param projectDir absolute root, from `ServerConfig.projectDir`.
 * @param candidate caller-supplied absolute or relative path.
 * @param argumentName the parameter name, so the error names what to fix.
 * @returns the resolved absolute path, guaranteed inside `projectDir`.
 * @throws SfMcpError `PATH_OUTSIDE_PROJECT` when it escapes; the message names
 *         the root so a model can retry with a path that works.
 */
export function resolveInsideProject(
  projectDir: string,
  candidate: string,
  argumentName: string,
): string {
  const root = resolve(projectDir);
  const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);

  if (!isInside(root, resolved)) {
    throw new SfMcpError(
      'PATH_OUTSIDE_PROJECT',
      `${argumentName} "${candidate}" resolves to "${resolved}", which is outside the project directory "${root}". This server only reads and writes inside that directory.`,
      `Pass a path inside "${root}", or restart the server with --project-dir pointing at the directory you meant.`,
    );
  }
  return resolved;
}

/**
 * Containment test on already-resolved paths.
 *
 * Uses `path.relative` rather than a string prefix, because a prefix test says
 * `/home/work-secrets` is inside `/home/work`. Appending a separator to the root
 * fixes that one case and is still wrong for drive-relative paths on Windows;
 * `relative` is the check that is correct on both platforms.
 */
export function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const rel = relative(root, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`);
}
