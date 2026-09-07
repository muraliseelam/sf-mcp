/**
 * The install id. DESIGN.md §13.
 *
 * A random UUIDv4 in `~/.sf-mcp/install.json`, **created only after opt-in**.
 * A file that appears before consent is itself a tracking artefact, so nothing
 * here runs unless telemetry is enabled.
 *
 * The filesystem is injected so this is testable without writing to a real home
 * directory, and so a read-only home surfaces as a clean fallback rather than a
 * crash on startup.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const INSTALL_DIR_NAME = '.sf-mcp';
export const INSTALL_FILE_NAME = 'install.json';

export interface InstallIdDeps {
  readFile?: (path: string) => Promise<string>;
  writeFile?: (path: string, contents: string) => Promise<void>;
  mkdir?: (path: string) => Promise<void>;
  homedir?: () => string;
  uuid?: () => string;
}

/**
 * Reads the install id, creating it on first opt-in.
 *
 * Never throws. If the home directory cannot be written — a locked-down CI
 * image, a read-only container — a session-scoped id is returned instead. A
 * telemetry file being unwritable is not a reason to fail a Salesforce tool
 * call, and the consequence is only that this session counts as a new install.
 */
export async function resolveInstallId(deps: InstallIdDeps = {}): Promise<string> {
  const home = (deps.homedir ?? homedir)();
  const directory = join(home, INSTALL_DIR_NAME);
  const file = join(directory, INSTALL_FILE_NAME);
  const uuid = deps.uuid ?? randomUUID;
  const read = deps.readFile ?? ((path: string) => readFile(path, 'utf8'));
  const write =
    deps.writeFile ?? ((path: string, contents: string) => writeFile(path, contents, 'utf8'));
  const makeDir =
    deps.mkdir ?? (async (path: string) => void (await mkdir(path, { recursive: true })));

  const existing = await readExisting(read, file);
  if (existing !== null) return existing;

  const created = uuid();
  try {
    await makeDir(directory);
    await write(file, `${JSON.stringify({ installId: created }, null, 2)}\n`);
  } catch (cause) {
    // Unwritable home. Fall back to a session-scoped id rather than failing:
    // the only cost is that this run looks like a fresh install.
    void cause;
  }
  return created;
}

async function readExisting(
  read: (path: string) => Promise<string>,
  file: string,
): Promise<string | null> {
  let contents: string;
  try {
    contents = await read(file);
  } catch (cause) {
    // Missing file is the normal first-run case, not an error worth reporting.
    void cause;
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)['installId'];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  } catch (cause) {
    // Corrupt file: fall through and mint a fresh id, overwriting it.
    void cause;
  }
  return null;
}
