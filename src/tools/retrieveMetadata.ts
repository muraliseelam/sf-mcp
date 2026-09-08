/**
 * `retrieve_metadata` — Tier 0. DESIGN.md §7.1, §9.2, §16 Q5.
 *
 * This tool returns *content*, which makes it the single biggest context risk in
 * the server. Two defences:
 *
 *  - `asFiles: true` is the **default**. The retrieve is unpacked to disk and the
 *    tool returns paths and sizes. A model that wants one class then reads one
 *    file, instead of pouring forty into the conversation.
 *  - `asFiles: false` inlines content and is capped per component, with a blob
 *    cursor for a component that cannot fit at all (§7.1). A half-copied Apex
 *    class is never returned — a model would read it as the whole file and
 *    reason about code that is not there.
 *
 * Q5: everything written or read is confined to `--project-dir`. Traversal out
 * of it is `PATH_OUTSIDE_PROJECT`, not a clamp, because silently rewriting a
 * path the caller asked for is its own kind of surprise.
 */

import { join } from 'node:path';

import { z } from 'zod';

import { BYTES_PER_TOKEN } from '../context/budget.js';
import { parseCursor, type BlobCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import { keyOf } from '../salesforce/metadata.js';
import type { RetrievedFile } from '../salesforce/orgProvider.js';
import type { ToolDefinition } from '../server/registry.js';
import { resolveInsideProject } from '../util/paths.js';
import {
  cursorFor,
  cursorParams,
  cursorSchema,
  targetOrgSchema,
  truncationNote,
} from './common.js';
import {
  createWriter,
  defineTool,
  itemBytes,
  type OrgSession,
  type ToolContext,
  type ToolOutcome,
} from './runtime.js';

/** Components per call. Each is a file; forty inlined files is not a page. */
export const MAX_RETRIEVE_COMPONENTS = 25;

/** Where a retrieve unpacks, relative to `--project-dir`. */
export const RETRIEVE_SUBDIR = '.sf-mcp/retrieved';

const DESCRIPTION = [
  'Retrieve metadata source — Apex bodies, Flow XML, object definitions — from the org. To find out what exists first, use list_metadata or list_apex_classes; this tool returns file content and is much more expensive. To understand a Flow, use explain_flow instead: it returns a numbered step list rather than several hundred lines of XML.',
  'Consumes one API call, plus disk under the server\u2019s --project-dir.',
  `Returns at most ${MAX_RETRIEVE_COMPONENTS} components. By default (asFiles: true) it writes them under ${RETRIEVE_SUBDIR} and returns paths and byte sizes, which is small and stays small.`,
  'Prefer the default and read the one file you need. asFiles: false inlines the source into this response and is capped per component; a component too large to inline is returned as a byte range with a cursor, never as a half file.',
  'A component the org does not have is reported in `missing` with the org\u2019s reason rather than failing the call, so one bad name does not cost you the other twenty-four.',
  'A path outside the project directory returns PATH_OUTSIDE_PROJECT naming the directory this server is confined to.',
].join(' ');

const schema = {
  components: z
    .array(
      z.object({
        type: z.string().min(1).describe('Metadata API type, for example ApexClass.'),
        fullName: z.string().min(1).describe('Component API name, for example AccountService.'),
      }),
    )
    .min(1)
    .max(MAX_RETRIEVE_COMPONENTS)
    .describe(
      `Components to retrieve. At most ${MAX_RETRIEVE_COMPONENTS} per call. Get the names from list_metadata rather than guessing them.`,
    ),
  asFiles: z
    .boolean()
    .optional()
    .describe(
      'Write to disk and return paths (default, true), or inline the source into this response (false). Inlining is capped per component and will truncate; only use it when you need the text immediately and know the component is small.',
    ),
  cursor: cursorSchema,
  targetOrg: targetOrgSchema,
};

interface FileEntry {
  type: string;
  fullName: string;
  path: string;
  bytes: number;
}

interface InlineEntry {
  type: string;
  fullName: string;
  bytes: number;
  content: string;
  /** Present only when this is part of a component, never when it is all of it. */
  byteRange?: { start: number; end: number; totalBytes: number };
}

export function retrieveMetadataTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'retrieve_metadata',
    tier: SafetyTier.Read,
    title: 'Retrieve metadata source',
    description: DESCRIPTION,
    schema,
    async body({ args, org }) {
      const targetDir = resolveInsideProject(
        ctx.config.projectDir,
        join(RETRIEVE_SUBDIR, org.summary.alias),
        'the retrieve directory',
      );

      const result = await org.connection.retrieveMetadata({
        components: args.components,
        targetDir,
      });

      const files = (Array.isArray(result.files) ? result.files : []).filter(isUsableFile);
      // Every returned path is re-checked against the project root: the org
      // supplies component names, and a name containing traversal must not be
      // able to steer a write outside the directory we confined the retrieve to.
      for (const file of files) {
        resolveInsideProject(
          ctx.config.projectDir,
          file.path,
          `the retrieved file for ${file.fullName}`,
        );
      }

      const missing = Array.isArray(result.missing) ? result.missing : [];

      return args.asFiles === false
        ? inlineComponents({ ctx, org, args, files, missing, result })
        : listFiles({ ctx, org, files, missing });
    },
  });
}

// --- asFiles: true -----------------------------------------------------------

function listFiles(input: {
  ctx: ToolContext;
  org: OrgSession;
  files: readonly RetrievedFile[];
  missing: readonly { type: string; fullName: string; reason: string }[];
}): ToolOutcome<unknown> {
  const writer = createWriter<FileEntry>(input.ctx, input.org.summary);
  const emitted: FileEntry[] = [];

  for (const file of input.files) {
    const entry: FileEntry = {
      type: file.type,
      fullName: file.fullName,
      path: file.path,
      bytes: file.bytes,
    };
    if (!writer.tryPush(entry)) break;
    emitted.push(entry);
  }

  const withheld = input.files.length - emitted.length;
  const data = {
    mode: 'files' as const,
    files: emitted,
    missing: input.missing,
    totalBytes: input.files.reduce((sum, file) => sum + file.bytes, 0),
  };

  if (withheld <= 0) {
    return { data, truncation: null, apiCalls: 1 };
  }
  return {
    data,
    truncation: truncationNote({
      returned: emitted.length,
      withheld,
      reason: 'component-cap' as const,
      // No cursor: the files are already on disk and named by the components the
      // caller asked for. Re-requesting the remainder by name is one call and
      // needs no continuation state.
      cursor: null,
      hint: `${withheld} retrieved file paths were withheld to stay within the response budget. The files are all on disk already; call again with just the components you still need listed.`,
    }),
    apiCalls: 1,
  };
}

// --- asFiles: false ----------------------------------------------------------

async function inlineComponents(input: {
  ctx: ToolContext;
  org: OrgSession;
  args: { cursor?: string | undefined; components: readonly { type: string; fullName: string }[] };
  files: readonly RetrievedFile[];
  missing: readonly { type: string; fullName: string; reason: string }[];
  result: { readFile(path: string): Promise<string> };
}): Promise<ToolOutcome<unknown>> {
  const { ctx, org, args, files, missing, result } = input;
  const resume = readBlobCursor(args, org.orgId18, ctx.now());

  // Resuming a blob means one component and one component only: the caller is
  // reading a specific file forward, and mixing other components into that page
  // would make the next cursor ambiguous.
  const ordered =
    resume === null ? files : files.filter((file) => keyOf(file) === resume.componentKey);
  if (resume !== null && ordered.length === 0) {
    throw new SfMcpError(
      'CURSOR_INVALID',
      `This cursor continues "${resume.componentKey}", which the org did not return this time.`,
      'Re-run retrieve_metadata for that component without a cursor.',
    );
  }

  const writer = createWriter<InlineEntry>(ctx, org.summary);
  const emitted: InlineEntry[] = [];
  let nextCursorState: BlobCursorState | null = null;

  for (const file of ordered) {
    const startOffset =
      resume !== null && keyOf(file) === resume.componentKey ? resume.byteOffset : 0;
    const text = await result.readFile(file.path);
    const buffer = Buffer.from(text, 'utf8');

    if (startOffset >= buffer.byteLength) continue;

    const room = roomInBytes(writer.remainingTokens, file, startOffset);
    if (room <= 0) break;

    const end = Math.min(buffer.byteLength, startOffset + room);
    const isWhole = startOffset === 0 && end === buffer.byteLength;
    const entry: InlineEntry = {
      type: file.type,
      fullName: file.fullName,
      bytes: buffer.byteLength,
      // `toString` on a byte slice can split a multi-byte character. Trimming
      // to the last complete character is the difference between a truncated
      // file and a corrupt one.
      content: sliceWholeCharacters(buffer, startOffset, end),
      ...(isWhole ? {} : { byteRange: { start: startOffset, end, totalBytes: buffer.byteLength } }),
    };

    if (!writer.tryPush(entry)) break;
    emitted.push(entry);

    if (!isWhole) {
      nextCursorState = {
        byteOffset: startOffset + Buffer.byteLength(entry.content, 'utf8'),
        totalBytes: buffer.byteLength,
        componentKey: keyOf(file),
      };
      break;
    }
  }

  const withheldComponents = ordered.length - emitted.length;
  const data = { mode: 'inline' as const, components: emitted, missing };

  if (nextCursorState === null && withheldComponents <= 0) {
    return { data, truncation: null, apiCalls: 1 };
  }

  const partial = nextCursorState;
  return {
    data,
    truncation: truncationNote({
      returned: emitted.length,
      withheld: partial === null ? withheldComponents : withheldComponents + 1,
      reason: 'token-budget' as const,
      cursor:
        partial === null
          ? null
          : cursorFor({
              kind: 'blob',
              orgId18: org.orgId18,
              state: partial,
              args,
              now: ctx.now(),
            }),
      hint:
        partial === null
          ? `${withheldComponents} components were withheld to stay within the response budget. Call again with asFiles omitted to get paths for all of them, then read the one you need.`
          : `"${partial.componentKey}" is ${partial.totalBytes} bytes and did not fit; bytes ${partial.byteOffset} onward were withheld. Pass this cursor for the next chunk, or call again with asFiles omitted and read the file from disk instead — that is one call rather than several.`,
    }),
    apiCalls: 1,
  };
}

/**
 * Bytes of content that would still fit.
 *
 * The wrapper — type, fullName, byte range, JSON escaping — is charged for
 * before the content is, because a component whose *metadata* does not fit
 * cannot have its content fit either.
 */
function roomInBytes(remainingTokens: number, file: RetrievedFile, startOffset: number): number {
  const wrapper = itemBytes({
    type: file.type,
    fullName: file.fullName,
    bytes: file.bytes,
    content: '',
    byteRange: { start: startOffset, end: file.bytes, totalBytes: file.bytes },
  });
  const remainingBytes = Math.floor(remainingTokens * BYTES_PER_TOKEN);
  // Halved: JSON escaping can double the byte cost of source text (every quote,
  // backslash and newline becomes two bytes), and over-estimating room here is
  // what would put the response over budget.
  return Math.floor((remainingBytes - wrapper) / 2);
}

/**
 * Slices whole UTF-8 characters only.
 *
 * `Buffer#toString` on an arbitrary byte range emits U+FFFD for a split
 * character. That is a silent corruption in the middle of source code, so the
 * slice is walked back to the last complete character instead.
 */
export function sliceWholeCharacters(buffer: Buffer, start: number, end: number): string {
  let stop = end;
  while (stop > start && isContinuationByte(buffer[stop])) stop -= 1;
  return buffer.subarray(start, stop).toString('utf8');
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0b1100_0000) === 0b1000_0000;
}

function isUsableFile(file: unknown): file is RetrievedFile {
  // unknown on purpose: these come back from a retrieve, so the shape is a
  // claim rather than a guarantee.
  if (typeof file !== 'object' || file === null) return false;
  const candidate = file as Partial<RetrievedFile>;
  return (
    typeof candidate.path === 'string' &&
    candidate.path.length > 0 &&
    typeof candidate.type === 'string' &&
    typeof candidate.fullName === 'string' &&
    typeof candidate.bytes === 'number' &&
    Number.isFinite(candidate.bytes)
  );
}

function readBlobCursor(
  args: { cursor?: string | undefined },
  orgId18: string,
  now: number,
): BlobCursorState | null {
  if (args.cursor === undefined) return null;
  return parseCursor({
    cursor: args.cursor,
    expectedKind: 'blob',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
}
