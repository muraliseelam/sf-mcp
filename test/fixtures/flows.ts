/**
 * Flow XML fixtures. DESIGN.md §14.
 *
 * Four shapes plus a malformed one, matching the fixture list in the design: a
 * screen flow, a record-triggered flow, a loop-heavy flow, and one containing an
 * element type this build deliberately does not handle.
 */

export const SCREEN_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Collect Case Details</label>
  <processType>Flow</processType>
  <status>Active</status>
  <start>
    <connector><targetReference>Welcome_Screen</targetReference></connector>
  </start>
  <screens>
    <name>Welcome_Screen</name>
    <label>Welcome</label>
    <connector><targetReference>Lookup_Account</targetReference></connector>
  </screens>
  <recordLookups>
    <name>Lookup_Account</name>
    <label>Get the Account</label>
    <connector><targetReference>Confirm_Screen</targetReference></connector>
  </recordLookups>
  <screens>
    <name>Confirm_Screen</name>
    <label>Confirm</label>
  </screens>
  <variables>
    <name>accountId</name>
    <dataType>String</dataType>
  </variables>
</Flow>`;

export const RECORD_TRIGGERED_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Route Large Opportunities</label>
  <processType>AutoLaunchedFlow</processType>
  <start>
    <connector><targetReference>Check_Amount</targetReference></connector>
  </start>
  <decisions>
    <name>Check_Amount</name>
    <label>Is Amount &gt; 10000?</label>
    <rules>
      <name>Yes</name>
      <label>yes</label>
      <connector><targetReference>Assign_Owner</targetReference></connector>
    </rules>
    <defaultConnector><targetReference>Update_Stage</targetReference></defaultConnector>
  </decisions>
  <assignments>
    <name>Assign_Owner</name>
    <label>Assign to Enterprise Rep</label>
    <connector><targetReference>Update_Stage</targetReference></connector>
  </assignments>
  <recordUpdates>
    <name>Update_Stage</name>
    <label>Update the Stage</label>
  </recordUpdates>
</Flow>`;

export const LOOP_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Process Line Items</label>
  <start>
    <connector><targetReference>Get_Items</targetReference></connector>
  </start>
  <recordLookups>
    <name>Get_Items</name>
    <label>Get Line Items</label>
    <connector><targetReference>Item_Loop</targetReference></connector>
  </recordLookups>
  <loops>
    <name>Item_Loop</name>
    <label>For each line item</label>
    <nextValueConnector><targetReference>Apply_Discount</targetReference></nextValueConnector>
    <noMoreValuesConnector><targetReference>Save_All</targetReference></noMoreValuesConnector>
  </loops>
  <assignments>
    <name>Apply_Discount</name>
    <label>Apply the discount</label>
    <connector><targetReference>Item_Loop</targetReference></connector>
  </assignments>
  <recordUpdates>
    <name>Save_All</name>
    <label>Save every item</label>
  </recordUpdates>
</Flow>`;

/** Contains `customErrors` (a resource) and `transforms` (an unhandled element). */
export const UNKNOWN_ELEMENT_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Uses A New Element</label>
  <start>
    <connector><targetReference>Get_Source</targetReference></connector>
  </start>
  <recordLookups>
    <name>Get_Source</name>
    <label>Get the source rows</label>
    <connector><targetReference>Reshape_Rows</targetReference></connector>
  </recordLookups>
  <transforms>
    <name>Reshape_Rows</name>
    <label>Reshape the rows</label>
    <connector><targetReference>Save_Rows</targetReference></connector>
  </transforms>
  <recordCreates>
    <name>Save_Rows</name>
    <label>Save the rows</label>
  </recordCreates>
</Flow>`;

/** Unreachable node: `Orphan` is never targeted by any connector. */
export const UNREACHABLE_NODE_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Has An Orphan</label>
  <start>
    <connector><targetReference>First</targetReference></connector>
  </start>
  <assignments>
    <name>First</name>
    <label>First step</label>
  </assignments>
  <assignments>
    <name>Orphan</name>
    <label>Nothing reaches me</label>
  </assignments>
</Flow>`;

/** A connector pointing at an element that does not exist. */
export const DANGLING_CONNECTOR_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Broken Connector</label>
  <start>
    <connector><targetReference>Only_Step</targetReference></connector>
  </start>
  <assignments>
    <name>Only_Step</name>
    <label>Points nowhere</label>
    <connector><targetReference>Does_Not_Exist</targetReference></connector>
  </assignments>
</Flow>`;

export const MALFORMED_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Truncated</label>
  <start>
    <connector><targetReference>A</targetReference></connector>
`;

export const DUPLICATE_NAME_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Ambiguous</label>
  <start><connector><targetReference>Step</targetReference></connector></start>
  <assignments><name>Step</name><label>One</label></assignments>
  <recordUpdates><name>Step</name><label>Two</label></recordUpdates>
</Flow>`;

/**
 * The pre-`<start>` form Salesforce still ships in its own `sfdc_default_`
 * flows: the first element is named by `<startElementReference>`, and the
 * decision's two outcomes both point at elements declared *before* it.
 */
export const LEGACY_START_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Legacy Start</label>
  <processType>AutoLaunchedFlow</processType>
  <assignments>
    <name>Outcome_True</name>
    <label>Outcome True</label>
  </assignments>
  <assignments>
    <name>Outcome_False</name>
    <label>Outcome False</label>
  </assignments>
  <decisions>
    <name>Condition_Builder</name>
    <label>Condition Builder</label>
    <defaultConnector><targetReference>Outcome_False</targetReference></defaultConnector>
    <rules>
      <name>MatchAll</name>
      <label>MatchAll</label>
      <connector><targetReference>Outcome_True</targetReference></connector>
    </rules>
  </decisions>
  <startElementReference>Condition_Builder</startElementReference>
</Flow>`;

/** A diamond: two branches that join. The join is not a loop. */
export const DIAMOND_FLOW = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Diamond</label>
  <processType>AutoLaunchedFlow</processType>
  <start>
    <connector><targetReference>Fork</targetReference></connector>
  </start>
  <decisions>
    <name>Fork</name>
    <label>Fork</label>
    <rules>
      <name>Left</name>
      <label>left</label>
      <connector><targetReference>Left_Step</targetReference></connector>
    </rules>
    <defaultConnector><targetReference>Right_Step</targetReference></defaultConnector>
  </decisions>
  <assignments>
    <name>Left_Step</name>
    <label>Left Step</label>
    <connector><targetReference>Merge</targetReference></connector>
  </assignments>
  <assignments>
    <name>Right_Step</name>
    <label>Right Step</label>
    <connector><targetReference>Merge</targetReference></connector>
  </assignments>
  <recordUpdates>
    <name>Merge</name>
    <label>Merge</label>
  </recordUpdates>
</Flow>`;
