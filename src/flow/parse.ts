/**
 * Flow XML into a node graph. DESIGN.md §9.3.
 *
 * Two fallback rules drive the whole design of this file:
 *
 *  - An **unrecognized element type is emitted, not dropped.** Dropping a node
 *    from a control-flow explanation is a correctness bug, not a cosmetic one:
 *    a reader would conclude the flow does something it does not.
 *  - **Malformed XML produces no partial result.** A partial control-flow
 *    listing is worse than no listing, so it is `METADATA_UNPARSEABLE`.
 */

import { XMLParser, XMLValidator } from 'fast-xml-parser';

import { SfMcpError } from '../errors.js';

/**
 * Element types the explainer has specific wording for. Anything else still
 * becomes a node — this set only decides whether it is labelled `[Unknown: …]`.
 */
export const KNOWN_ELEMENT_KINDS: ReadonlySet<string> = new Set([
  'recordLookups',
  'recordCreates',
  'recordUpdates',
  'recordDeletes',
  'decisions',
  'assignments',
  'loops',
  'screens',
  'subflows',
  'actionCalls',
  'waits',
  'orchestratedStages',
]);

/**
 * Top-level containers that carry a `name` but are **not** steps: resources,
 * not control flow. Without this list every variable would appear as a node.
 */
const NON_ELEMENT_CONTAINERS: ReadonlySet<string> = new Set([
  'variables',
  'constants',
  'formulas',
  'textTemplates',
  'choices',
  'dynamicChoiceSets',
  'stages',
  'processMetadataValues',
  'customErrors',
  'collectionProcessors',
]);

export interface FlowConnector {
  /** `next`, `default`, `fault`, `nextValue`, `noMoreValues`, `rule`, … */
  role: string;
  /** Element name of the destination. */
  target: string;
  /** Branch label where the source provides one, e.g. a decision rule's label. */
  label?: string;
}

export interface FlowNode {
  name: string;
  label: string;
  /** The XML element type, e.g. `decisions`. */
  kind: string;
  /** False when {@link KNOWN_ELEMENT_KINDS} does not contain `kind`. */
  known: boolean;
  connectors: FlowConnector[];
}

export interface FlowGraph {
  flowName: string;
  /** Element the `<start>` connects to; `null` when the flow has no start. */
  startTarget: string | null;
  /** Nodes keyed by element name. */
  nodes: ReadonlyMap<string, FlowNode>;
  /** Element names in document order, which is the tie-break for traversal. */
  documentOrder: readonly string[];
}

/**
 * Parses Flow metadata XML.
 *
 * @throws SfMcpError `METADATA_UNPARSEABLE` naming the Flow and the parser's
 *         position. No partial graph is ever returned.
 */
export function parseFlow(xml: string, flowName: string): FlowGraph {
  assertWellFormed(xml, flowName);

  const parser = new XMLParser({
    ignoreAttributes: true,
    parseTagValue: false,
    trimValues: true,
  });

  let document: unknown;
  try {
    document = parser.parse(xml) as unknown;
  } catch (cause) {
    throw unparseable(flowName, `the XML parser rejected it: ${describe(cause)}`, cause);
  }

  const flow = asRecord(asRecord(document)?.['Flow']);
  if (flow === undefined) {
    throw unparseable(flowName, 'the document has no root <Flow> element');
  }

  const nodes = new Map<string, FlowNode>();
  const documentOrder: string[] = [];

  for (const [kind, raw] of Object.entries(flow)) {
    if (NON_ELEMENT_CONTAINERS.has(kind) || kind === 'start') continue;

    for (const candidate of toArray(raw)) {
      const record = asRecord(candidate);
      const name = asText(record?.['name']);
      if (record === undefined || name === undefined) continue;

      if (nodes.has(name)) {
        throw unparseable(
          flowName,
          `two elements share the name "${name}", so connectors targeting it are ambiguous`,
        );
      }

      nodes.set(name, {
        name,
        label: asText(record['label']) ?? name,
        kind,
        known: KNOWN_ELEMENT_KINDS.has(kind),
        connectors: extractConnectors(record),
      });
      documentOrder.push(name);
    }
  }

  return {
    flowName,
    startTarget: extractStartTarget(flow),
    nodes,
    documentOrder,
  };
}

/**
 * Validates before parsing so that a syntax error reports a line and column.
 * `XMLParser` alone is lenient and would hand back a half-formed object, which
 * is exactly the partial result this must not produce.
 */
function assertWellFormed(xml: string, flowName: string): void {
  const result = XMLValidator.validate(xml, { allowBooleanAttributes: true });
  if (result === true) return;

  const { err } = result;
  throw unparseable(flowName, `${err.msg} (line ${err.line}, column ${err.col}, code ${err.code})`);
}

function extractStartTarget(flow: Record<string, unknown>): string | null {
  const start = asRecord(flow['start']);
  if (start !== undefined) {
    const connectors = extractConnectors(start);
    // `scheduledPaths` and similar can add several; the plain `connector` is
    // the immediate path and is what the numbered listing follows.
    const target =
      connectors.find((connector) => connector.role === 'next')?.target ??
      connectors[0]?.target ??
      null;
    if (target !== null) return target;
  }

  // Flows saved before the `<start>` element existed — and every flow
  // Salesforce ships under the `sfdc_default_` prefix — name their first element
  // in `<startElementReference>` instead. Found in the first real-org run: such
  // a flow was rendered as three unreachable steps with "loops back" on every
  // connector, because nothing was reachable from a start that had no target.
  return asText(flow['startElementReference']) ?? null;
}

/**
 * Collects every outgoing edge on a node.
 *
 * Driven by key shape rather than a fixed list, so a connector on an element
 * type this build has never seen is still followed. That is the same rule as
 * emitting unknown nodes: the graph must not quietly lose an edge.
 */
function extractConnectors(node: Record<string, unknown>): FlowConnector[] {
  const plain: FlowConnector[] = [];
  const branches: FlowConnector[] = [];
  const fallbacks: FlowConnector[] = [];

  // Order is deliberate and matches how a flow reads in Setup: the immediate
  // path, then the named branches, then the fallback. A decision listed as
  // "default first" would put the least informative edge in front of the ones
  // that explain the decision.
  for (const [key, value] of Object.entries(node)) {
    if (key === 'connector') {
      pushTargets(plain, value, 'next');
    } else if (key.endsWith('Connector')) {
      pushTargets(fallbacks, value, key.slice(0, -'Connector'.length));
    }
  }

  // Branch containers carry their own labelled connectors one level down.
  for (const [containerKey, role] of [
    ['rules', 'rule'],
    ['waitEvents', 'waitEvent'],
    ['scheduledPaths', 'scheduledPath'],
  ] as const) {
    for (const branch of toArray(node[containerKey])) {
      const record = asRecord(branch);
      if (record === undefined) continue;
      const label = asText(record['label']) ?? asText(record['name']);
      for (const connector of extractConnectors(record)) {
        branches.push({
          role,
          target: connector.target,
          ...(label === undefined ? {} : { label }),
        });
      }
    }
  }

  return [...plain, ...branches, ...fallbacks];
}

function pushTargets(into: FlowConnector[], value: unknown, role: string): void {
  for (const candidate of toArray(value)) {
    const target = asText(asRecord(candidate)?.['targetReference']);
    if (target !== undefined) into.push({ role, target });
  }
}

// --- Small helpers -----------------------------------------------------------

function toArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function unparseable(flowName: string, detail: string, cause?: unknown): SfMcpError {
  return new SfMcpError(
    'METADATA_UNPARSEABLE',
    `Flow "${flowName}" could not be parsed: ${detail}. No partial step list is returned, because a partial control-flow listing would read as complete.`,
    `Retrieve the Flow again with retrieve_metadata and check it is complete, or open it in Setup to confirm it saves.`,
    cause,
  );
}
