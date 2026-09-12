/**
 * Flow parsing and explanation. DESIGN.md §9.3, failure-table rows 15–16.
 *
 * The two rows are correctness rules, not cosmetics: dropping a node makes a
 * reader conclude the flow does something it does not, and a partial step list
 * from malformed XML reads as complete.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import { explainFlow } from '../../src/flow/explain.js';
import { parseFlow } from '../../src/flow/parse.js';
import {
  DANGLING_CONNECTOR_FLOW,
  DIAMOND_FLOW,
  DUPLICATE_NAME_FLOW,
  LEGACY_START_FLOW,
  LOOP_FLOW,
  MALFORMED_FLOW,
  RECORD_TRIGGERED_FLOW,
  SCREEN_FLOW,
  UNKNOWN_ELEMENT_FLOW,
  UNREACHABLE_NODE_FLOW,
} from '../fixtures/flows.js';

function explain(xml: string, name = 'Test_Flow', maxSteps?: number) {
  return explainFlow(parseFlow(xml, name), maxSteps === undefined ? {} : { maxSteps });
}

describe('parseFlow', () => {
  it('reads the start target and every element node', () => {
    const graph = parseFlow(SCREEN_FLOW, 'Collect_Case_Details');

    expect(graph.startTarget).toBe('Welcome_Screen');
    expect([...graph.nodes.keys()]).toEqual(['Welcome_Screen', 'Confirm_Screen', 'Lookup_Account']);
  });

  it('does not mistake a resource for a step', () => {
    // `variables` carries a `name` too; treating it as a node would put a
    // variable in the middle of a control-flow listing.
    const graph = parseFlow(SCREEN_FLOW, 'Collect_Case_Details');

    expect(graph.nodes.has('accountId')).toBe(false);
  });

  it('collects labelled decision branches and the default connector', () => {
    const graph = parseFlow(RECORD_TRIGGERED_FLOW, 'Route');
    const decision = graph.nodes.get('Check_Amount')!;

    expect(decision.kind).toBe('decisions');
    // Rules before the default: the named branches explain the decision, the
    // fallback does not.
    expect(decision.connectors).toEqual([
      { role: 'rule', target: 'Assign_Owner', label: 'yes' },
      { role: 'default', target: 'Update_Stage' },
    ]);
  });

  it('collects both loop connectors', () => {
    const loop = parseFlow(LOOP_FLOW, 'Process').nodes.get('Item_Loop')!;

    expect(loop.connectors).toEqual([
      { role: 'nextValue', target: 'Apply_Discount' },
      { role: 'noMoreValues', target: 'Save_All' },
    ]);
  });

  it('keeps an unknown element type as a node, flagged as unknown (row 16)', () => {
    const graph = parseFlow(UNKNOWN_ELEMENT_FLOW, 'New_Element');
    const node = graph.nodes.get('Reshape_Rows')!;

    expect(node.known).toBe(false);
    expect(node.kind).toBe('transforms');
    // And its edge is followed, so the rest of the flow is still reachable.
    expect(node.connectors).toEqual([{ role: 'next', target: 'Save_Rows' }]);
  });

  it('falls back to the element name when a label is missing', () => {
    const xml = `<Flow><start><connector><targetReference>A</targetReference></connector></start><assignments><name>A</name></assignments></Flow>`;

    expect(parseFlow(xml, 'F').nodes.get('A')!.label).toBe('A');
  });

  describe('malformed input (row 15)', () => {
    it('refuses truncated XML with a position, and returns no partial list', () => {
      expect(() => parseFlow(MALFORMED_FLOW, 'Truncated_Flow')).toThrow(SfMcpError);

      try {
        parseFlow(MALFORMED_FLOW, 'Truncated_Flow');
        expect.unreachable('should have thrown');
      } catch (cause) {
        const error = cause as SfMcpError;
        expect(error.code).toBe('METADATA_UNPARSEABLE');
        expect(error.message).toContain('Truncated_Flow');
        expect(error.message).toMatch(/line \d+, column \d+/);
        expect(error.message).toMatch(/No partial step list/);
      }
    });

    it('refuses a document with no Flow root', () => {
      expect(() => parseFlow('<NotAFlow></NotAFlow>', 'X')).toThrow(/no root <Flow> element/);
    });

    it('refuses two elements sharing a name, because connectors become ambiguous', () => {
      expect(() => parseFlow(DUPLICATE_NAME_FLOW, 'Ambiguous')).toThrow(
        /two elements share the name/,
      );
    });
  });
});

describe('explainFlow', () => {
  it('numbers steps depth-first from the start', () => {
    const result = explain(SCREEN_FLOW);

    expect(result.steps.map((step) => step.name)).toEqual([
      'Welcome_Screen',
      'Lookup_Account',
      'Confirm_Screen',
    ]);
    expect(result.totalSteps).toBe(3);
    expect(result.withheld).toBe(0);
  });

  it('renders a decision in the documented shape', () => {
    const result = explain(RECORD_TRIGGERED_FLOW);

    expect(result.steps[0]!.text).toBe(
      '1. [Decision] "Is Amount > 10000?" → yes: step 2, default: step 3',
    );
  });

  it('names a terminal step as ending', () => {
    const result = explain(SCREEN_FLOW);

    expect(result.steps.at(-1)!.text).toContain('→ end');
  });

  it('emits a loop once and marks the back edge (never unrolls)', () => {
    const result = explain(LOOP_FLOW);
    const applyDiscount = result.steps.find((step) => step.name === 'Apply_Discount')!;
    const loop = result.steps.find((step) => step.name === 'Item_Loop')!;

    expect(result.steps.filter((step) => step.name === 'Item_Loop')).toHaveLength(1);
    expect(applyDiscount.text).toContain(`loops back to step ${loop.step}`);
    expect(applyDiscount.transitions[0]!.isBackEdge).toBe(true);
  });

  it('starts from <startElementReference> when a flow predates <start> (first real-org run)', () => {
    const result = explain(LEGACY_START_FLOW);

    expect(result.steps.map((step) => step.name)).toEqual([
      'Condition_Builder',
      'Outcome_True',
      'Outcome_False',
    ]);
    expect(result.unreachableCount).toBe(0);
    expect(result.steps[0]!.text).toBe(
      '1. [Decision] "Condition Builder" → MatchAll: step 2, default: step 3',
    );
    expect(result.steps[0]!.transitions.every((t) => !t.isBackEdge)).toBe(true);
  });

  it('does not call a join a loop: only an edge to an ancestor is a back edge', () => {
    const result = explain(DIAMOND_FLOW);
    const right = result.steps.find((step) => step.name === 'Right_Step')!;
    const merge = result.steps.find((step) => step.name === 'Merge')!;

    // Merge was numbered through the left branch, so it has a lower step than
    // Right_Step. The edge from Right_Step to it is a join, not a loop.
    expect(merge.step).toBeLessThan(right.step);
    expect(right.transitions[0]).toEqual({
      label: 'next',
      targetStep: merge.step,
      isBackEdge: false,
    });
    expect(right.text).not.toContain('loops back');
    expect(right.text).toContain(`→ next: step ${merge.step}`);
  });

  it('labels an unhandled element rather than dropping it (row 16)', () => {
    const result = explain(UNKNOWN_ELEMENT_FLOW);
    const unknown = result.steps.find((step) => step.name === 'Reshape_Rows')!;

    expect(unknown.kindLabel).toBe('Unknown: transforms');
    expect(unknown.text).toBe('2. [Unknown: transforms] "Reshape the rows" → next: step 3');
    // The step after it is still listed, so the flow is not truncated at the
    // first thing this build does not recognise.
    expect(result.steps.map((step) => step.name)).toContain('Save_Rows');
  });

  it('emits an unreachable node, flagged, rather than omitting it', () => {
    const result = explain(UNREACHABLE_NODE_FLOW);
    const orphan = result.steps.find((step) => step.name === 'Orphan')!;

    expect(orphan.reachable).toBe(false);
    expect(orphan.text).toContain('(unreachable from start)');
    expect(result.unreachableCount).toBe(1);
  });

  it('reports a connector that points at a missing element', () => {
    const result = explain(DANGLING_CONNECTOR_FLOW);

    expect(result.steps[0]!.text).toContain('unresolved target "Does_Not_Exist"');
  });

  it('caps at maxSteps and reports what it withheld', () => {
    const result = explain(SCREEN_FLOW, 'Test_Flow', 2);

    expect(result.steps).toHaveLength(2);
    expect(result.totalSteps).toBe(3);
    expect(result.withheld).toBe(1);
  });

  it('rejects a nonsensical maxSteps rather than returning nothing', () => {
    expect(() => explain(SCREEN_FLOW, 'Test_Flow', 0)).toThrow(RangeError);
  });

  it('handles a flow with no start element', () => {
    const xml = `<Flow><assignments><name>A</name><label>Only</label></assignments></Flow>`;
    const result = explain(xml);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]!.reachable).toBe(false);
  });

  it('handles a flow with no elements at all', () => {
    const result = explain('<Flow><label>Empty</label></Flow>');

    expect(result.steps).toEqual([]);
    expect(result.totalSteps).toBe(0);
  });
});
