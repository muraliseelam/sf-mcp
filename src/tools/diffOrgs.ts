/**
 * `diff_orgs` — Tier 0. DESIGN.md §7.5, §9.2, and failure row 20.
 *
 * Two rules shape this tool.
 *
 * **O(n).** The comparison is a map build per org plus one pass over the union
 * of keys. On two 10,000-component orgs the nested-scan version is 100 million
 * comparisons; this is 20,000 map writes and 20,000 lookups.
 *
 * **Refuse rather than mislead.** Row 20: when truncation would produce a
 * *misleading* answer rather than an incomplete one, refuse. A truncated row
 * list reads as "here are 120 of 50,000" and is fine. A truncated diff reads as
 * "these are the differences between your orgs" and is a correctness failure —
 * so a content diff over the cap is refused with the parameter that would make
 * it answerable, and never silently shortened.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { z } from 'zod';

import { parseCursor, type MetadataCursorState } from '../context/cursor.js';
import { SfMcpError } from '../errors.js';
import { SafetyTier } from '../safety/tiers.js';
import {
  diffPresence,
  filterComponents,
  keyOf,
  type ComponentDifference,
} from '../salesforce/metadata.js';
import type { ToolDefinition } from '../server/registry.js';
import { resolveInsideProject } from '../util/paths.js';
import { RETRIEVE_SUBDIR } from './retrieveMetadata.js';
import { cursorFor, cursorParams, cursorSchema, truncationNote } from './common.js';
import { flattenListings, loadListings } from './metadataListing.js';
import {
  createWriter,
  defineTool,
  resolveSession,
  type OrgSession,
  type ToolContext,
  pageOutcome,
} from './runtime.js';

/** Types per call, matching `list_metadata`. */
export const MAX_DIFF_TYPES = 10;

/**
 * Components a content diff will retrieve. §9.2: "content mode capped at 200".
 *
 * Above this the tool refuses. Retrieving 10,000 components to hash them is not
 * a slow answer, it is a different tool.
 */
export const CONTENT_DIFF_CAP = 200;

const DESCRIPTION = [
  'Compare metadata between two orgs — what exists in one and not the other, and what has been modified. For a single org\u2019s inventory use list_metadata; this makes two orgs\u2019 worth of calls.',
  'Consumes one API call per three types, per org, and caches each org\u2019s listing for five minutes.',
  'Returns one budget-bounded page of differences; components identical in both are reported as a count, not a list.',
  'Default mode "presence" compares existence and lastModifiedDate and is O(n) — use it first. Note that a differing lastModifiedDate means the component was saved, not necessarily that its content changed; mode "content" retrieves and hashes to answer that, and is capped at ' +
    `${CONTENT_DIFF_CAP} components.`,
  `Above that cap the call is refused with RESULT_TOO_LARGE rather than truncated, because a shortened diff reads as a complete one. Narrow with types or namePattern and run it again.`,
  'A cursor from one org pair cannot be used for another: it returns CURSOR_ORG_MISMATCH.',
].join(' ');

const schema = {
  sourceOrg: z
    .string()
    .min(1)
    .describe('Alias or username of the org treated as the source. Must be authenticated.'),
  targetOrg: z
    .string()
    .min(1)
    .describe('Alias or username of the org compared against. Must be authenticated.'),
  types: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_DIFF_TYPES)
    .describe(
      `Metadata API type names to compare, for example ["ApexClass", "Flow"]. At most ${MAX_DIFF_TYPES}; each three cost one API call per org.`,
    ),
  mode: z
    .enum(['presence', 'content'])
    .optional()
    .describe(
      `"presence" (default) compares existence and lastModifiedDate, is O(n) and needs no retrieve. "content" retrieves both sides and compares hashes, and is refused above ${CONTENT_DIFF_CAP} components.`,
    ),
  namePattern: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Keep only components whose fullName matches. Substring, or a glob when it contains * or ?. This is how you bring a content diff under the cap.',
    ),
  cursor: cursorSchema,
};

export function diffOrgsTool(ctx: ToolContext): ToolDefinition {
  return defineTool(ctx, {
    name: 'diff_orgs',
    tier: SafetyTier.Read,
    title: 'Compare metadata between two orgs',
    description: DESCRIPTION,
    schema,
    // `targetOrg` here names the org to compare *against*, not the org the call
    // runs on. Declaring `sourceOrg` keeps `meta.org` — and the cursor's org
    // binding — describing the org the diff is anchored to.
    orgArg: 'sourceOrg',
    async body({ args, org: source }) {
      const target = await resolveSession(ctx, args.targetOrg);

      if (source.orgId18 === target.orgId18) {
        throw new SfMcpError(
          'ORG_NOT_FOUND',
          `"${args.sourceOrg}" and "${args.targetOrg}" resolve to the same org (${source.summary.username}), so there is nothing to compare.`,
          'Pass two different aliases. `sf org list` shows which aliases are authenticated.',
        );
      }

      const sourceLoad = await loadListings(ctx, source, args.types);
      const targetLoad = await loadListings(ctx, target, args.types);
      const filter = { namePattern: args.namePattern };

      const sourceComponents = filterComponents(flattenListings(sourceLoad, args.types), filter);
      const targetComponents = filterComponents(flattenListings(targetLoad, args.types), filter);

      const diff = diffPresence(sourceComponents, targetComponents);
      let apiCalls = sourceLoad.apiCalls + targetLoad.apiCalls;
      let differences: readonly ComponentDifference[] = diff.differences;

      if (args.mode === 'content') {
        const union = new Set([...sourceComponents.map(keyOf), ...targetComponents.map(keyOf)])
          .size;
        if (union > CONTENT_DIFF_CAP) {
          throw contentDiffTooLarge(union, args.types, args.namePattern);
        }
        const compared = await compareContent({
          ctx,
          source,
          target,
          differences: diff.differences,
          sourceComponents,
          targetComponents,
        });
        differences = compared.differences;
        apiCalls += compared.apiCalls;
      }

      const start = readCursor(args, source.orgId18, ctx.now());
      const remaining = differences.slice(start);

      const writer = createWriter<ComponentDifference>(ctx, source.summary);
      const emitted: ComponentDifference[] = [];
      for (const entry of remaining) {
        if (!writer.tryPush(entry)) break;
        emitted.push(entry);
      }

      const nextIndex = start + emitted.length;
      const withheld = differences.length - nextIndex;
      const data = {
        mode: args.mode ?? 'presence',
        sourceOrg: source.summary.alias,
        targetOrg: target.summary.alias,
        differences: emitted,
        differenceCount: differences.length,
        identicalCount: diff.identicalCount,
        sourceComponentCount: diff.sourceCount,
        targetComponentCount: diff.targetCount,
      };

      if (withheld <= 0) {
        return pageOutcome(data, 'differences', null, apiCalls);
      }

      return pageOutcome(
        data,
        'differences',
        truncationNote({
          returned: emitted.length,
          withheld,
          reason: 'component-cap',
          cursor: cursorFor({
            kind: 'metadata',
            orgId18: source.orgId18,
            state: { typeIndex: 0, itemIndex: nextIndex },
            args,
            now: ctx.now(),
          }),
          // This page is a bounded page of a *complete* difference list — the
          // count is in `data`, so the answer is incomplete rather than
          // misleading, which is the distinction row 20 turns on.
          hint: `${withheld} of ${differences.length} differences were withheld to stay within the response budget. The full count is in data.differenceCount, so nothing is hidden. Narrow with namePattern or fewer types, or pass this cursor to continue.`,
        }),
        apiCalls,
      );
    },
  });
}

/**
 * Upgrades a presence diff to a content diff.
 *
 * Only components that exist on both sides are hashed: one that exists on a
 * single side is already fully described by `source-only` / `target-only`, and
 * retrieving it would spend an API call to learn nothing. Components whose dates
 * match are re-checked too, because a date match is not a content match.
 */
async function compareContent(input: {
  ctx: ToolContext;
  source: OrgSession;
  target: OrgSession;
  differences: readonly ComponentDifference[];
  sourceComponents: readonly { type: string; fullName: string }[];
  targetComponents: readonly { type: string; fullName: string }[];
}): Promise<{ differences: readonly ComponentDifference[]; apiCalls: number }> {
  const targetKeys = new Set(input.targetComponents.map(keyOf));
  const inBoth = input.sourceComponents.filter((component) => targetKeys.has(keyOf(component)));

  if (inBoth.length === 0) {
    return { differences: input.differences, apiCalls: 0 };
  }

  const [sourceHashes, targetHashes] = await Promise.all([
    hashComponents(input.ctx, input.source, inBoth),
    hashComponents(input.ctx, input.target, inBoth),
  ]);

  const byKey = new Map(input.differences.map((entry) => [keyOf(entry), entry]));

  for (const component of inBoth) {
    const key = keyOf(component);
    const sourceHash = sourceHashes.get(key);
    const targetHash = targetHashes.get(key);

    // A component we could not retrieve from either side keeps whatever the
    // presence diff said. Claiming "identical" from a failed retrieve would be
    // the exact misleading answer this tool refuses to give.
    if (sourceHash === undefined || targetHash === undefined) continue;

    if (sourceHash === targetHash) {
      byKey.delete(key);
    } else if (!byKey.has(key)) {
      byKey.set(key, { type: component.type, fullName: component.fullName, status: 'different' });
    }
  }

  return {
    differences: [...byKey.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)),
    apiCalls: 2,
  };
}

async function hashComponents(
  ctx: ToolContext,
  org: OrgSession,
  components: readonly { type: string; fullName: string }[],
): Promise<ReadonlyMap<string, string>> {
  const targetDir = resolveInsideProject(
    ctx.config.projectDir,
    join(RETRIEVE_SUBDIR, org.summary.alias),
    'the retrieve directory',
  );
  const retrieved = await org.connection.retrieveMetadata({ components, targetDir });

  const hashes = new Map<string, string>();
  for (const file of retrieved.files) {
    const text = await retrieved.readFile(file.path);
    // Line endings are normalised before hashing: a retrieve that differs only
    // in CRLF versus LF is not a difference anybody wants reported.
    hashes.set(keyOf(file), createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex'));
  }
  return hashes;
}

function contentDiffTooLarge(
  count: number,
  types: readonly string[],
  namePattern: string | undefined,
): SfMcpError {
  const narrowing =
    namePattern === undefined
      ? 'Add namePattern to select the components you care about'
      : 'Tighten namePattern further';
  return new SfMcpError(
    'RESULT_TOO_LARGE',
    `A content diff over ${count} components exceeds the cap of ${CONTENT_DIFF_CAP}. It is refused rather than truncated: a shortened diff reads as the complete list of differences, which would be wrong rather than merely incomplete.`,
    `${narrowing}, or compare fewer of these types (${types.join(', ')}) at a time. Running mode "presence" first is O(n) and usually identifies the handful worth a content diff.`,
  );
}

function readCursor(args: { cursor?: string | undefined }, orgId18: string, now: number): number {
  if (args.cursor === undefined) return 0;
  const state: MetadataCursorState = parseCursor({
    cursor: args.cursor,
    expectedKind: 'metadata',
    orgId18,
    params: cursorParams(args as Record<string, unknown>),
    now,
  });
  return Math.max(0, state.itemIndex);
}
