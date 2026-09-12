/**
 * Flow graph into an ordered, numbered explanation. DESIGN.md §9.3.
 *
 * Output shape: `1. [Decision] "Is Amount > 10000?" → yes: step 2, default: step 7`.
 *
 * **Loops are emitted once**, with an explicit "loops back to step N" marker.
 * Unrolling is how a flow explainer produces a 50,000-line answer, so every node
 * is visited exactly once and a back edge is rendered as a reference.
 */

import type { FlowGraph, FlowNode } from './parse.js';

/** Human-facing name for each element kind, used in the `[Kind]` prefix. */
const KIND_LABELS: Readonly<Record<string, string>> = {
  recordLookups: 'Get Records',
  recordCreates: 'Create Records',
  recordUpdates: 'Update Records',
  recordDeletes: 'Delete Records',
  decisions: 'Decision',
  assignments: 'Assignment',
  loops: 'Loop',
  screens: 'Screen',
  subflows: 'Subflow',
  actionCalls: 'Action',
  waits: 'Wait',
  orchestratedStages: 'Stage',
};

export interface FlowTransition {
  /** Branch label where there is one, otherwise the connector role. */
  label: string;
  /** 1-based step number of the destination. */
  targetStep: number;
  /** True when the destination was already visited — a back edge. */
  isBackEdge: boolean;
}

export interface FlowStep {
  /** 1-based. */
  step: number;
  kind: string;
  /** `Decision`, or `Unknown: someNewElementType` for an unhandled kind. */
  kindLabel: string;
  name: string;
  label: string;
  known: boolean;
  /** True when nothing in the flow reaches this node from `<start>`. */
  reachable: boolean;
  transitions: FlowTransition[];
  /** One line, ready to print. */
  text: string;
}

export interface FlowExplanation {
  flowName: string;
  steps: FlowStep[];
  /** Total nodes in the flow, whether or not they fit under `maxSteps`. */
  totalSteps: number;
  /** Steps omitted by `maxSteps`. */
  withheld: number;
  /** Nodes present in the flow that `<start>` cannot reach. */
  unreachableCount: number;
}

export interface ExplainFlowOptions {
  /** Cap on emitted steps. Defaults to 200. */
  maxSteps?: number;
}

export const DEFAULT_MAX_STEPS = 200;

/**
 * Walks the graph from `<start>` in a deterministic order and numbers each node
 * once.
 *
 * Nodes unreachable from `<start>` are appended in document order and flagged
 * rather than dropped, for the same reason unknown element types are kept: an
 * explanation that silently omits part of a flow misleads more than it informs.
 */
export function explainFlow(graph: FlowGraph, options: ExplainFlowOptions = {}): FlowExplanation {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError(`maxSteps must be a positive whole number; received ${String(maxSteps)}.`);
  }

  const { order, backEdges } = traversalOrder(graph);
  const stepByName = new Map<string, number>();
  order.forEach((name, index) => stepByName.set(name, index + 1));

  const reachable = reachableNames(graph);
  const emitted: FlowStep[] = [];

  for (const [index, name] of order.entries()) {
    if (emitted.length >= maxSteps) break;
    const node = graph.nodes.get(name);
    if (node === undefined) continue;
    emitted.push(toStep(node, index + 1, stepByName, reachable.has(name), backEdges));
  }

  return {
    flowName: graph.flowName,
    steps: emitted,
    totalSteps: order.length,
    withheld: order.length - emitted.length,
    unreachableCount: order.length - reachable.size,
  };
}

/**
 * Depth-first from the start node, following connectors in declaration order,
 * then every remaining node in document order.
 *
 * Depth-first rather than breadth-first because it keeps a branch's steps
 * adjacent, which is how a reader follows a flow.
 *
 * The walk also decides which edges are **loops**. An edge is a back edge only
 * when its target is an ancestor on the current path — the definition of a
 * cycle. The earlier rule, "target step number is not greater than mine",
 * called every join a loop: in a diamond (decision → A → merge, decision →
 * B → merge) the edge from B to the merge points at a lower step number and is
 * not a loop at all. Found in the first real-org run.
 */
function traversalOrder(graph: FlowGraph): { order: string[]; backEdges: ReadonlySet<string> } {
  const visited = new Set<string>();
  const onPath = new Set<string>();
  const order: string[] = [];
  const backEdges = new Set<string>();

  const visit = (name: string): void => {
    if (visited.has(name)) return;
    const node = graph.nodes.get(name);
    // A connector may name an element that does not exist; that is the Flow's
    // problem, not a parse failure, and it surfaces as a dangling transition.
    if (node === undefined) return;

    visited.add(name);
    onPath.add(name);
    order.push(name);
    for (const connector of node.connectors) {
      if (onPath.has(connector.target)) {
        backEdges.add(edgeKey(name, connector.target));
      } else {
        visit(connector.target);
      }
    }
    onPath.delete(name);
  };

  if (graph.startTarget !== null) visit(graph.startTarget);
  for (const name of graph.documentOrder) visit(name);

  return { order, backEdges };
}

/** Element names cannot contain a NUL, so this cannot collide. */
function edgeKey(from: string, to: string): string {
  return `${from}\u0000${to}`;
}

function reachableNames(graph: FlowGraph): Set<string> {
  const seen = new Set<string>();
  if (graph.startTarget === null) return seen;

  const stack = [graph.startTarget];
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    const node = graph.nodes.get(name);
    if (node === undefined) continue;
    seen.add(name);
    for (const connector of node.connectors) stack.push(connector.target);
  }
  return seen;
}

function toStep(
  node: FlowNode,
  step: number,
  stepByName: ReadonlyMap<string, number>,
  reachable: boolean,
  backEdges: ReadonlySet<string>,
): FlowStep {
  const transitions: FlowTransition[] = [];

  for (const connector of node.connectors) {
    const targetStep = stepByName.get(connector.target);
    // A connector pointing at a missing element is rendered in the text below
    // rather than silently dropped.
    if (targetStep === undefined) continue;
    transitions.push({
      label: connector.label ?? connector.role,
      targetStep,
      isBackEdge: backEdges.has(edgeKey(node.name, connector.target)),
    });
  }

  const kindLabel = node.known ? (KIND_LABELS[node.kind] ?? node.kind) : `Unknown: ${node.kind}`;

  const danglingTargets = node.connectors
    .filter((connector) => !stepByName.has(connector.target))
    .map((connector) => connector.target);

  return {
    step,
    kind: node.kind,
    kindLabel,
    name: node.name,
    label: node.label,
    known: node.known,
    reachable,
    transitions,
    text: renderStep({ step, kindLabel, node, transitions, reachable, danglingTargets }),
  };
}

function renderStep(input: {
  step: number;
  kindLabel: string;
  node: FlowNode;
  transitions: readonly FlowTransition[];
  reachable: boolean;
  danglingTargets: readonly string[];
}): string {
  const head = `${input.step}. [${input.kindLabel}] "${input.node.label}"`;

  const arrows = input.transitions.map((transition) =>
    transition.isBackEdge
      ? `${transition.label}: loops back to step ${transition.targetStep}`
      : `${transition.label}: step ${transition.targetStep}`,
  );
  for (const missing of input.danglingTargets) {
    arrows.push(`unresolved target "${missing}"`);
  }

  const suffix = arrows.length > 0 ? ` → ${arrows.join(', ')}` : ' → end';
  return input.reachable ? `${head}${suffix}` : `${head}${suffix} (unreachable from start)`;
}
