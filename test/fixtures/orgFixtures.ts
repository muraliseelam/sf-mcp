/**
 * The scenarios DESIGN.md is written against, as fixtures.
 *
 * Every one of these is a case where the naive implementation produces a
 * plausible-looking wrong answer rather than an obvious failure — a 50,000-row
 * result that silently loses 1,880 rows, a failed deploy whose three errors are
 * pushed out of the response by 4,000 successes. Fixtures exist so those cases
 * are exercised on every run rather than reasoned about once.
 */

import { testFailureQuery, testRunResultQuery } from '../../src/salesforce/apexTests.js';
import type {
  DeployStatusResult,
  DescribeSObjectResult,
  FileProperties,
  QueryResult,
} from '../../src/salesforce/orgProvider.js';

/** A 900-field Account: the describe that does not fit in any budget (§7.4). */
export function hugeDescribe(fieldCount = 900): DescribeSObjectResult {
  const fields = Array.from({ length: fieldCount }, (_, index) => ({
    name: index === 0 ? 'Id' : index === 1 ? 'Name' : `Custom_Field_${index}__c`,
    label: index === 1 ? 'Account Name' : `Custom Field ${index}`,
    type: index % 7 === 0 ? 'reference' : index % 3 === 0 ? 'picklist' : 'string',
    length: 255,
    nillable: index > 2,
    createable: index > 1,
    updateable: index > 1,
    custom: index > 1,
    nameField: index === 1,
    ...(index % 7 === 0 ? { referenceTo: ['Contact'] } : {}),
  }));

  return {
    name: 'Account',
    label: 'Account',
    custom: false,
    createable: true,
    updateable: true,
    deletable: true,
    queryable: true,
    fields,
  };
}

/**
 * A 50,000-row result as a chain of 2,000-row batches.
 *
 * This is the fixture that catches the mid-batch cursor bug: the batches are
 * genuinely 2,000 rows each, so a pager that resumes from `nextRecordsUrl` after
 * stopping partway through one loses the remainder of that batch.
 */
export function hugeQuery(options: {
  soql: string;
  totalSize?: number;
  batchSize?: number;
  /** Widens each row so the token budget, not the row cap, ends the page. */
  padBytes?: number;
}): { responses: Record<string, QueryResult<unknown>>; expectedIds: readonly string[] } {
  const totalSize = options.totalSize ?? 50_000;
  const batchSize = options.batchSize ?? 2_000;
  const responses: Record<string, QueryResult<unknown>> = {};
  const expectedIds: string[] = [];

  for (let start = 0; start < totalSize; start += batchSize) {
    const end = Math.min(start + batchSize, totalSize);
    const records = [];
    for (let index = start; index < end; index += 1) {
      const id = `001${String(index).padStart(15, '0')}`;
      expectedIds.push(id);
      records.push({
        attributes: { type: 'Account', url: `/services/data/v62.0/sobjects/Account/${id}` },
        Id: id,
        Name: `Account ${index}`,
        ...(options.padBytes === undefined ? {} : { Description: 'x'.repeat(options.padBytes) }),
      });
    }

    const key = start === 0 ? options.soql : locatorFor(start);
    const done = end >= totalSize;
    responses[key] = {
      done,
      totalSize,
      records,
      ...(done ? {} : { nextRecordsUrl: locatorFor(end) }),
    };
  }

  return { responses, expectedIds };
}

export function locatorFor(offset: number): string {
  return `/services/data/v62.0/query/01g000000000000-${offset}`;
}

/** A 10,000-component listing (§7.5). */
export function hugeListing(type: string, count = 10_000): readonly FileProperties[] {
  return Array.from({ length: count }, (_, index) => ({
    type,
    fullName: `${type}_${String(index).padStart(5, '0')}`,
    id: `01p${String(index).padStart(15, '0')}`,
    lastModifiedDate: '2026-01-15T10:00:00.000Z',
    lastModifiedByName: 'Sam Example',
    createdDate: '2025-06-01T10:00:00.000Z',
    fileName: `${type.toLowerCase()}/${type}_${index}`,
    manageableState: 'unmanaged',
  }));
}

/**
 * A failed deploy with 4,000 successes and three errors.
 *
 * The successes are what push the answer out of the response if they are
 * serialised, which is the whole reason `toDeploySummary` reduces them to a
 * count.
 */
export function failedDeploy(deployId = '0Af000000000001AAA'): DeployStatusResult {
  return {
    id: deployId,
    status: 'Failed',
    done: true,

    numberComponentsTotal: 4_003,
    numberComponentsDeployed: 4_000,
    numberComponentErrors: 3,
    numberTestsTotal: 120,
    numberTestsCompleted: 118,
    numberTestErrors: 2,
    createdDate: '2026-02-01T09:00:00.000Z',
    completedDate: '2026-02-01T09:14:00.000Z',
    details: {
      componentSuccesses: Array.from({ length: 4_000 }, (_, index) => ({
        componentType: 'ApexClass',
        fullName: `Deployed_${index}`,
        fileName: `classes/Deployed_${index}.cls`,
        success: true,
      })),
      componentFailures: [
        {
          componentType: 'ApexClass',
          fullName: 'AccountService',
          fileName: 'classes/AccountService.cls',
          problem: 'Variable does not exist: acctId',
          problemType: 'Error',
          lineNumber: 42,
          columnNumber: 17,
        },
        {
          componentType: 'ApexTrigger',
          fullName: 'AccountTrigger',
          fileName: 'triggers/AccountTrigger.trigger',
          problem: 'Method does not exist or incorrect signature: AccountService.handle(Id)',
          problemType: 'Error',
          lineNumber: 8,
          columnNumber: 5,
        },
        {
          componentType: 'Flow',
          fullName: 'Account_Onboarding',
          fileName: 'flows/Account_Onboarding.flow',
          problem: 'The flow references a field that does not exist.',
          problemType: 'Error',
        },
      ],
      runTestResult: {
        failures: [
          {
            name: 'AccountServiceTest',
            methodName: 'testCreate',
            message: 'System.NullPointerException: Attempt to de-reference a null object',
            stackTrace: 'Class.AccountServiceTest.testCreate: line 19, column 1',
          },
          {
            name: 'AccountServiceTest',
            methodName: 'testUpdate',
            message: 'System.AssertException: Assertion Failed',
            stackTrace: 'Class.AccountServiceTest.testUpdate: line 44, column 1',
          },
        ],
      },
    },
  };
}

/**
 * A **validation** that failed at scale: 4,000 successes and 300 errors.
 *
 * `failedDeploy` above has three errors, which fit. This one does not: the
 * failure list alone is far larger than any budget, which is what forces
 * `deploy_validate` to truncate and to say where the rest can be read. The
 * `checkOnly` flag is on the fixture because a validation result is what the org
 * actually returns for this tool.
 */
export function hugeValidationFailure(
  deployId = '0Af000000000002AAA',
  failureCount = 300,
): DeployStatusResult {
  return {
    id: deployId,
    status: 'Failed',
    done: true,
    success: false,
    checkOnly: true,
    numberComponentsTotal: 4_300,
    numberComponentsDeployed: 4_000,
    numberComponentErrors: failureCount,
    numberTestsTotal: 0,
    numberTestsCompleted: 0,
    numberTestErrors: 0,
    createdDate: '2026-02-01T09:00:00.000Z',
    completedDate: '2026-02-01T09:22:00.000Z',
    details: {
      componentSuccesses: Array.from({ length: 4_000 }, (_, index) => ({
        componentType: 'ApexClass',
        fullName: `Validated_${index}`,
        fileName: `classes/Validated_${index}.cls`,
      })),
      componentFailures: Array.from({ length: failureCount }, (_, index) => ({
        componentType: 'ApexClass',
        fullName: `Broken_${String(index).padStart(4, '0')}`,
        fileName: `classes/Broken_${index}.cls`,
        problem: `Variable does not exist: someIdentifierWithAReasonablyLongName_${index}`,
        problemType: 'Error',
        lineNumber: index + 1,
        columnNumber: 9,
      })),
    },
  };
}

/**
 * A test run that failed at hostile scale.
 *
 * Every failing method carries a long stack trace, because dropping stack traces
 * is the single decision that makes a failing run reportable at all — and a
 * fixture without them would let that decision be quietly reverted.
 *
 * Returns the query responses keyed by the exact SOQL the tool issues, built
 * with the tool's own query builders so the fixture cannot drift from them.
 */
export function apexTestRunFixture(options: {
  testRunId?: string;
  status?: string;
  failureCount?: number;
  methodsEnqueued?: number;
  batchSize?: number;
  /** Length of each failure message, to make the budget bite. */
  messageBytes?: number;
}): {
  testRunId: string;
  responses: Record<string, QueryResult<unknown>>;
  expectedMethods: readonly string[];
} {
  const testRunId = options.testRunId ?? '707000000000001AAA';
  const failureCount = options.failureCount ?? 0;
  const methodsEnqueued = options.methodsEnqueued ?? Math.max(failureCount, 1);
  const batchSize = options.batchSize ?? 2_000;
  const messageBytes = options.messageBytes ?? 80;
  const status = options.status ?? (failureCount > 0 ? 'Failed' : 'Completed');

  const responses: Record<string, QueryResult<unknown>> = {
    [testRunResultQuery(testRunId)]: {
      done: true,
      totalSize: 1,
      records: [
        {
          AsyncApexJobId: testRunId,
          Status: status,
          ClassesEnqueued: Math.ceil(methodsEnqueued / 10),
          ClassesCompleted: Math.ceil(methodsEnqueued / 10),
          MethodsEnqueued: methodsEnqueued,
          MethodsCompleted: methodsEnqueued,
          MethodsFailed: failureCount,
          StartTime: '2026-02-01T09:00:00.000Z',
          EndTime: '2026-02-01T09:04:00.000Z',
          TestTime: 240_000,
        },
      ],
    },
  };

  const expectedMethods: string[] = [];
  const failureSoql = testFailureQuery(testRunId);

  for (let start = 0; start < failureCount; start += batchSize) {
    const end = Math.min(start + batchSize, failureCount);
    const records = [];
    for (let index = start; index < end; index += 1) {
      const methodName = `testCase_${String(index).padStart(5, '0')}`;
      expectedMethods.push(methodName);
      records.push({
        attributes: { type: 'ApexTestResult', url: `/tooling/ApexTestResult/${index}` },
        ApexClass: { Name: `Suite_${Math.floor(index / 25)}` },
        MethodName: methodName,
        Outcome: 'Fail',
        Message: `System.AssertException: Assertion Failed. ${'d'.repeat(messageBytes)}`,
        // Never returned by the tool. Present so a test can prove it is dropped.
        StackTrace: `Class.Suite.${methodName}: line 19, column 1\n${'STACKFRAME '.repeat(120)}`,
      });
    }

    const key = start === 0 ? failureSoql : locatorFor(start);
    const done = end >= failureCount;
    responses[key] = {
      done,
      totalSize: failureCount,
      records,
      ...(done ? {} : { nextRecordsUrl: locatorFor(end) }),
    };
  }

  if (failureCount === 0) {
    responses[failureSoql] = { done: true, totalSize: 0, records: [] };
  }

  return { testRunId, responses, expectedMethods };
}

/** A small, well-formed Flow with a decision and a loop. */
export const SIMPLE_FLOW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Account_Onboarding</fullName>
  <label>Account Onboarding</label>
  <start>
    <connector><targetReference>Check_Type</targetReference></connector>
  </start>
  <decisions>
    <name>Check_Type</name>
    <label>Check Account Type</label>
    <rules>
      <name>Is_Customer</name>
      <label>Is Customer</label>
      <connector><targetReference>Send_Welcome</targetReference></connector>
    </rules>
    <defaultConnector><targetReference>Log_Other</targetReference></defaultConnector>
    <defaultConnectorLabel>Otherwise</defaultConnectorLabel>
  </decisions>
  <actionCalls>
    <name>Send_Welcome</name>
    <label>Send Welcome Email</label>
  </actionCalls>
  <recordCreates>
    <name>Log_Other</name>
    <label>Log Other Type</label>
  </recordCreates>
</Flow>`;

/** A flow with an element type this server does not know about (row 16). */
export const UNKNOWN_ELEMENT_FLOW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Future_Flow</fullName>
  <start>
    <connector><targetReference>Brand_New_Thing</targetReference></connector>
  </start>
  <someFutureElementType>
    <name>Brand_New_Thing</name>
    <label>A Thing From The Future</label>
  </someFutureElementType>
</Flow>`;

/** Not XML at all (row 15). */
export const MALFORMED_FLOW_XML = '<Flow><start><connector>oh no';

/** Limits with the daily request budget nearly gone. */
export const EXHAUSTED_LIMITS = {
  DailyApiRequests: { Max: 15_000, Remaining: 300 },
  DataStorageMB: { Max: 1_024, Remaining: 512 },
  DailyAsyncApexExecutions: { Max: 250_000, Remaining: 249_000 },
};
