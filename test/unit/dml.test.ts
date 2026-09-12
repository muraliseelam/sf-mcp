/**
 * DML validation, preview and result shaping. DESIGN.md §8.5, §9.2.
 *
 * Pure module, hostile fixtures. Three properties matter more than the rest and
 * each has its own block: nothing that is not plainly an identifier is ever
 * interpolated into SOQL, a plan lists one effect per record, and a response
 * the org did not fully account for never becomes a report of success.
 */

import { describe, expect, it } from 'vitest';

import { SfMcpError } from '../../src/errors.js';
import {
  MAX_DML_RECORDS,
  MAX_EFFECT_DETAIL_CHARS,
  MAX_NAMED_MISSING,
  MAX_VALUE_CHARS,
  assertAllPresent,
  assertIdentifier,
  buildEffects,
  buildPreviewQuery,
  cascadeChildRelationships,
  formatValue,
  indexPreviewRows,
  matchKey,
  nameFieldOf,
  normalizeDmlResults,
  soqlLiteral,
  unknownsFor,
  validateDml,
  type DmlInput,
} from '../../src/salesforce/dml.js';
import type { DescribeSObjectResult } from '../../src/salesforce/orgProvider.js';
import { escapeSoqlString } from '../../src/soql/guard.js';

const ID_1 = '001000000000001AAA';
const ID_2 = '001000000000002AAA';

function refusal(act: () => unknown): SfMcpError {
  try {
    act();
  } catch (cause) {
    return cause as SfMcpError;
  }
  return expect.unreachable('should have thrown');
}

function ids(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `001${String(index).padStart(12, '0')}AAA`);
}

// --- Validation --------------------------------------------------------------

describe('validateDml', () => {
  it('accepts a plain insert and reports its fields sorted', () => {
    const validated = validateDml({
      operation: 'insert',
      sobject: 'Account',
      records: [{ Name: 'Acme', Industry: 'Tech' }, { Name: 'Beta' }],
    });

    expect(validated.fields).toEqual(['Industry', 'Name']);
    expect(validated.ids).toEqual([]);
    expect(validated.externalIds).toEqual([]);
  });

  it('refuses an object name that is not an API name, before any org call', () => {
    for (const sobject of ['Account Name', "Account'", 'Account.Name', '1Account', 'A(b)']) {
      const error = refusal(() =>
        validateDml({ operation: 'insert', sobject, records: [{ Name: 'x' }] }),
      );
      expect(error.code).toBe('INVALID_ARGUMENT');
      expect(error.message).toContain('not a Salesforce API name');
    }
  });

  it('refuses a field name that is not an API name, naming the record', () => {
    const error = refusal(() =>
      validateDml({ operation: 'insert', sobject: 'Account', records: [{ 'Name Label': 'x' }] }),
    );

    expect(error.message).toContain('records[0]');
    expect(error.remediation).toContain('describe_object');
  });

  it('refuses no records, and a record with no fields', () => {
    expect(
      refusal(() => validateDml({ operation: 'insert', sobject: 'Account', records: [] })).message,
    ).toContain('No records');
    expect(
      refusal(() => validateDml({ operation: 'insert', sobject: 'Account', records: [{}] }))
        .message,
    ).toContain('records[0] has no fields');
  });

  it('refuses more than 200 records, and explains it is the atomicity boundary', () => {
    const records = ids(MAX_DML_RECORDS + 1).map((Id) => ({ Id }));

    const error = refusal(() => validateDml({ operation: 'delete', sobject: 'Account', records }));

    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('201 records');
    expect(error.message).toContain('all-or-nothing');
    expect(error.remediation).toContain('batches of at most 200');
  });

  it('accepts exactly 200', () => {
    const records = ids(MAX_DML_RECORDS).map((Id) => ({ Id }));

    expect(validateDml({ operation: 'delete', sobject: 'Account', records }).ids).toHaveLength(200);
  });

  it('refuses a nested value, and says to set relationships by id', () => {
    const error = refusal(() =>
      validateDml({
        operation: 'insert',
        sobject: 'Contact',
        // Cast: the input type forbids this, and that is what is being tested.
        records: [{ Account: { Ext__c: 'x' } } as unknown as Record<string, string>],
      }),
    );

    expect(error.message).toContain('records[0].Account');
    expect(error.message).toContain('of type object');
    expect(error.remediation).toContain('primitive');
  });

  it('refuses an array value and a non-finite number', () => {
    expect(
      refusal(() =>
        validateDml({
          operation: 'insert',
          sobject: 'A',
          records: [{ Tags: [1] } as unknown as Record<string, string>],
        }),
      ).message,
    ).toContain('an array');
    expect(
      refusal(() =>
        validateDml({ operation: 'insert', sobject: 'A', records: [{ Amount: Number.NaN }] }),
      ).message,
    ).toContain('NaN');
  });

  describe('insert', () => {
    it('refuses an Id, since the org assigns ids', () => {
      const error = refusal(() =>
        validateDml({
          operation: 'insert',
          sobject: 'Account',
          records: [{ Id: ID_1, Name: 'x' }],
        }),
      );

      expect(error.message).toContain('an insert creates records');
      expect(error.remediation).toContain('"update"');
    });
  });

  describe('update', () => {
    it('requires an Id on every record, and a real-looking one', () => {
      expect(
        refusal(() =>
          validateDml({ operation: 'update', sobject: 'Account', records: [{ Name: 'x' }] }),
        ).message,
      ).toContain('has no Id');
      expect(
        refusal(() =>
          validateDml({
            operation: 'update',
            sobject: 'Account',
            records: [{ Id: 'not-an-id', Name: 'x' }],
          }),
        ).message,
      ).toContain('not a Salesforce record id');
    });

    it('accepts a 15-character id', () => {
      const validated = validateDml({
        operation: 'update',
        sobject: 'Account',
        records: [{ Id: ID_1.slice(0, 15), Name: 'x' }],
      });

      expect(validated.ids).toEqual([ID_1.slice(0, 15)]);
    });

    it('refuses a record that sets only Id, since it would change nothing', () => {
      expect(
        refusal(() =>
          validateDml({ operation: 'update', sobject: 'Account', records: [{ Id: ID_1 }] }),
        ).message,
      ).toContain('would change nothing');
    });

    it('refuses two records with the same Id', () => {
      const error = refusal(() =>
        validateDml({
          operation: 'update',
          sobject: 'Account',
          records: [
            { Id: ID_1, Name: 'a' },
            { Id: ID_1, Name: 'b' },
          ],
        }),
      );

      expect(error.message).toContain('share the same value for Id');
    });

    it('collects the ids in submission order and excludes Id from fields', () => {
      const validated = validateDml({
        operation: 'update',
        sobject: 'Account',
        records: [
          { Id: ID_2, Name: 'b' },
          { Id: ID_1, Name: 'a', Rating: null },
        ],
      });

      expect(validated.ids).toEqual([ID_2, ID_1]);
      expect(validated.fields).toEqual(['Name', 'Rating']);
    });
  });

  describe('delete', () => {
    it('refuses a record that carries fields as well as Id', () => {
      const error = refusal(() =>
        validateDml({
          operation: 'delete',
          sobject: 'Account',
          records: [{ Id: ID_1, Name: 'x' }],
        }),
      );

      expect(error.message).toContain('cannot apply field values');
    });

    it('accepts Id-only records', () => {
      expect(
        validateDml({
          operation: 'delete',
          sobject: 'Account',
          records: [{ Id: ID_1 }, { Id: ID_2 }],
        }).ids,
      ).toEqual([ID_1, ID_2]);
    });
  });

  describe('upsert', () => {
    const base: DmlInput = {
      operation: 'upsert',
      sobject: 'Account',
      externalIdField: 'Ext__c',
      records: [{ Ext__c: 'A-1', Name: 'Acme' }],
    };

    it('needs externalIdField', () => {
      const error = refusal(() => validateDml({ ...base, externalIdField: undefined }));

      expect(error.message).toContain('needs externalIdField');
    });

    it('validates externalIdField as an identifier', () => {
      expect(refusal(() => validateDml({ ...base, externalIdField: "Ext__c'" })).message).toContain(
        'externalIdField',
      );
    });

    it('refuses an Id, since an upsert matches on the external id', () => {
      expect(
        refusal(() => validateDml({ ...base, records: [{ Id: ID_1, Ext__c: 'A-1' }] })).message,
      ).toContain('matches on the external id field "Ext__c"');
    });

    it('refuses a record with no value for the external id', () => {
      for (const records of [[{ Name: 'x' }], [{ Ext__c: '', Name: 'x' }], [{ Ext__c: null }]]) {
        expect(refusal(() => validateDml({ ...base, records })).message).toContain(
          'no value for the external id field',
        );
      }
    });

    it('refuses duplicate external ids, and collects them otherwise', () => {
      expect(
        refusal(() =>
          validateDml({ ...base, records: [{ Ext__c: 'A-1' }, { Ext__c: 'A-1', Name: 'y' }] }),
        ).message,
      ).toContain('share the same value');

      const validated = validateDml({ ...base, records: [{ Ext__c: 'A-1' }, { Ext__c: 7 }] });
      expect(validated.externalIds).toEqual(['A-1', 7]);
    });
  });
});

describe('assertIdentifier', () => {
  it('accepts namespaced custom names and rejects everything else', () => {
    expect(() => assertIdentifier('ns__My_Object__c', 'x')).not.toThrow();
    expect(() => assertIdentifier('Account', 'x')).not.toThrow();
    expect(() => assertIdentifier('', 'x')).toThrow(SfMcpError);
    expect(() => assertIdentifier('a b', 'x')).toThrow(SfMcpError);
    expect(() => assertIdentifier('a;b', 'x')).toThrow(SfMcpError);
  });
});

// --- The preview read --------------------------------------------------------

describe('buildPreviewQuery', () => {
  it('reads nothing for an insert', () => {
    const validated = validateDml({
      operation: 'insert',
      sobject: 'Account',
      records: [{ Name: 'x' }],
    });

    expect(buildPreviewQuery(validated)).toBeNull();
  });

  it('reads Id plus every proposed field for an update', () => {
    const validated = validateDml({
      operation: 'update',
      sobject: 'Opportunity',
      records: [{ Id: ID_1, Amount: 500, StageName: 'Closed Won' }],
    });

    expect(buildPreviewQuery(validated)).toBe(
      `SELECT Id, Amount, StageName FROM Opportunity WHERE Id IN ('${ID_1}')`,
    );
  });

  it('reads Id plus the requested extra columns for a delete', () => {
    const validated = validateDml({
      operation: 'delete',
      sobject: 'Account',
      records: [{ Id: ID_1 }, { Id: ID_2 }],
    });

    expect(buildPreviewQuery(validated, ['Name'])).toBe(
      `SELECT Id, Name FROM Account WHERE Id IN ('${ID_1}', '${ID_2}')`,
    );
  });

  it('matches an upsert on the external id, with every literal escaped', () => {
    const hostile = "A'; DELETE FROM Account WHERE Name='";
    const validated = validateDml({
      operation: 'upsert',
      sobject: 'Account',
      externalIdField: 'Ext__c',
      records: [{ Ext__c: hostile, Name: 'x' }, { Ext__c: 7 }, { Ext__c: true }],
    });

    const soql = buildPreviewQuery(validated);

    expect(soql).toBe(
      `SELECT Id, Ext__c, Name FROM Account WHERE Ext__c IN ('${escapeSoqlString(hostile)}', 7, true)`,
    );
    // The quote inside the hostile value is escaped, so it cannot end the literal:
    // every quote before "; DELETE" is preceded by a backslash.
    expect(soql).toContain("\\'; DELETE");
    expect(soql).not.toMatch(/[^\\]'; DELETE/);
  });
});

describe('soqlLiteral and matchKey', () => {
  it('renders each primitive as SOQL', () => {
    expect(soqlLiteral(null)).toBe('null');
    expect(soqlLiteral("O'Neil")).toBe(`'${escapeSoqlString("O'Neil")}'`);
    expect(soqlLiteral(true)).toBe('true');
    expect(soqlLiteral(12.5)).toBe('12.5');
  });

  it('matches primitives by their string form and nothing else', () => {
    expect(matchKey('A-1')).toBe('A-1');
    expect(matchKey(7)).toBe('7');
    expect(matchKey(false)).toBe('false');
    expect(matchKey(null)).toBeUndefined();
    expect(matchKey({ a: 1 })).toBeUndefined();
    expect(matchKey(undefined)).toBeUndefined();
  });
});

describe('indexPreviewRows', () => {
  it('indexes rows by the key and skips rows without one', () => {
    const index = indexPreviewRows(
      [{ Id: ID_1, Name: 'a' }, { Name: 'no id' }, { Id: null }, { Id: { nested: true } }],
      'Id',
      'Account',
    );

    expect([...index.keys()]).toEqual([ID_1]);
  });

  it('refuses two rows with the same key, since an upsert on it has no single outcome', () => {
    const error = refusal(() =>
      indexPreviewRows([{ Ext__c: 'A-1' }, { Ext__c: 'A-1' }], 'Ext__c', 'Account'),
    );

    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('More than one Account record has Ext__c = "A-1"');
    expect(error.remediation).toContain('External ID and Unique');
  });
});

describe('assertAllPresent', () => {
  const validated = validateDml({
    operation: 'delete',
    sobject: 'Account',
    records: ids(MAX_NAMED_MISSING + 5).map((Id) => ({ Id })),
  });

  it('passes when every id came back', () => {
    expect(() => assertAllPresent(validated, new Set(validated.ids))).not.toThrow();
  });

  it('refuses with NOT_FOUND, naming the first ten and counting the rest', () => {
    const error = refusal(() => assertAllPresent(validated, new Set([validated.ids[0]!])));

    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain(`did not return 14 of the 15 Account record(s)`);
    expect(error.message).toContain(validated.ids[1]);
    expect(error.message).toContain(' and 4 more');
    expect(error.message).toContain('Nothing has been executed');
    expect(error.remediation).toContain('all-or-nothing');
  });
});

// --- Effects -----------------------------------------------------------------

describe('buildEffects', () => {
  it('lists one create per inserted record with its fields', () => {
    const validated = validateDml({
      operation: 'insert',
      sobject: 'Account',
      records: [{ Name: 'Acme', Rating: null }, { Name: 'Beta' }],
    });

    expect(buildEffects({ validated, current: new Map() })).toEqual([
      { verb: 'create', target: 'Account', detail: 'Name="Acme", Rating=null' },
      { verb: 'create', target: 'Account', detail: 'Name="Beta"' },
    ]);
  });

  it('shows current → proposed for an update, and marks an unchanged field', () => {
    const validated = validateDml({
      operation: 'update',
      sobject: 'Opportunity',
      records: [{ Id: ID_1, Amount: 500, StageName: 'Closed Won' }],
    });
    const current = new Map([[ID_1, { Id: ID_1, Amount: 100, StageName: 'Closed Won' }]]);

    expect(buildEffects({ validated, current })).toEqual([
      {
        verb: 'update',
        target: `Opportunity:${ID_1}`,
        detail: 'Amount: 100 → 500; StageName: "Closed Won" (unchanged)',
      },
    ]);
  });

  it('shows only the proposed value when no current row is known', () => {
    const validated = validateDml({
      operation: 'update',
      sobject: 'Account',
      records: [{ Id: ID_1, Name: 'x' }],
    });

    expect(buildEffects({ validated, current: new Map() })[0]?.detail).toBe('Name → "x"');
  });

  it('names a deleted record by its name field when the describe supplied one', () => {
    const validated = validateDml({
      operation: 'delete',
      sobject: 'Account',
      records: [{ Id: ID_1 }, { Id: ID_2 }],
    });
    const current = new Map([[ID_1, { Id: ID_1, Name: 'Acme' }]]);

    const effects = buildEffects({ validated, current, nameField: 'Name' });

    expect(effects[0]).toEqual({
      verb: 'delete',
      target: `Account:${ID_1}`,
      detail: 'Name "Acme", and anything that cascades from it',
    });
    expect(effects[1]?.detail).toBe('the whole record, plus anything that cascades from it');
  });

  it('classifies each upsert record as create or update from the org read', () => {
    const validated = validateDml({
      operation: 'upsert',
      sobject: 'Account',
      externalIdField: 'Ext__c',
      records: [
        { Ext__c: 'A-1', Name: 'Acme' },
        { Ext__c: 'A-2', Name: 'New' },
      ],
    });
    const current = new Map([['A-1', { Id: ID_1, Ext__c: 'A-1', Name: 'Old' }]]);

    const effects = buildEffects({ validated, current });

    expect(effects[0]).toEqual({
      verb: 'update',
      target: `Account:${ID_1}`,
      detail: 'matched on Ext__c = "A-1"; Ext__c: "A-1" (unchanged); Name: "Old" → "Acme"',
    });
    expect(effects[1]).toEqual({
      verb: 'create',
      target: 'Account (new)',
      detail: 'no record has Ext__c = "A-2", so this would insert: Ext__c="A-2", Name="New"',
    });
  });

  it('says "unknown" rather than stringifying a row whose Id is not a string', () => {
    const validated = validateDml({
      operation: 'upsert',
      sobject: 'Account',
      externalIdField: 'Ext__c',
      records: [{ Ext__c: 'A-1', Name: 'x' }],
    });
    const current = new Map([['A-1', { Id: { odd: true }, Ext__c: 'A-1' }]]);

    expect(buildEffects({ validated, current })[0]?.target).toBe('Account:unknown');
  });

  it('bounds every detail string, so a plan cannot grow without limit per record', () => {
    const validated = validateDml({
      operation: 'insert',
      sobject: 'Account',
      records: [
        Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`F${i}__c`, 'v'.repeat(70)])),
      ],
    });

    const detail = buildEffects({ validated, current: new Map() })[0]?.detail ?? '';

    expect(detail).toHaveLength(MAX_EFFECT_DETAIL_CHARS);
    expect(detail.endsWith('…')).toBe(true);
  });
});

describe('formatValue', () => {
  it('quotes strings so an empty one is visible and "500" differs from 500', () => {
    expect(formatValue('')).toBe('""');
    expect(formatValue('500')).toBe('"500"');
    expect(formatValue(500)).toBe('500');
    expect(formatValue(true)).toBe('true');
    expect(formatValue(null)).toBe('null');
    expect(formatValue(undefined)).toBe('null');
  });

  it('clamps a long string inside the quotes', () => {
    const text = formatValue('x'.repeat(MAX_VALUE_CHARS + 20));

    expect(JSON.parse(text)).toHaveLength(MAX_VALUE_CHARS);
    expect(text).toContain('…');
  });

  it('describes an org value that is not a primitive rather than printing [object Object]', () => {
    expect(formatValue({ attributes: {} })).toBe('a object value');
    expect(formatValue([1, 2])).toBe('a list of 2');
  });
});

// --- What the preview cannot know --------------------------------------------

const DESCRIBE: DescribeSObjectResult = {
  name: 'Account',
  fields: [
    { name: 'Id' },
    { name: 'Name', nameField: true },
    { name: 'Industry', nameField: false },
  ],
  childRelationships: [
    { cascadeDelete: true, childSObject: 'Contact', relationshipName: 'Contacts' },
    { cascadeDelete: false, childSObject: 'Opportunity', relationshipName: 'Opportunities' },
    { cascadeDelete: true, childSObject: 'Case' },
    { cascadeDelete: true },
    null,
    'junk',
  ],
};

describe('cascadeChildRelationships and nameFieldOf', () => {
  it('keeps only cascading, well-formed relationships and falls back to the child name', () => {
    expect(cascadeChildRelationships(DESCRIBE)).toEqual([
      { childSObject: 'Contact', relationshipName: 'Contacts' },
      { childSObject: 'Case', relationshipName: 'Case' },
    ]);
  });

  it('returns nothing for a missing describe or a malformed list', () => {
    expect(cascadeChildRelationships(undefined)).toEqual([]);
    expect(cascadeChildRelationships({ name: 'A', childRelationships: undefined })).toEqual([]);
  });

  it('finds the name field, or nothing', () => {
    expect(nameFieldOf(DESCRIBE)).toBe('Name');
    expect(nameFieldOf({ name: 'A', fields: [{ name: 'Id' }] })).toBeUndefined();
    expect(nameFieldOf(undefined)).toBeUndefined();
  });
});

describe('unknownsFor', () => {
  it('always names triggers and recalculations', () => {
    const unknowns = unknownsFor({ operation: 'insert', cascades: null });

    expect(unknowns).toHaveLength(2);
    expect(unknowns[0]).toContain('triggers');
    expect(unknowns[1]).toContain('Roll-up');
  });

  it('for a delete, says when the describe failed rather than implying "none"', () => {
    const text = unknownsFor({ operation: 'delete', cascades: null }).join('\n');

    expect(text).toContain('could not read the object describe');
    expect(text).toContain('Do not read this absence as "none"');
    expect(text).toContain('recycle bin');
  });

  it('for a delete, names the cascading children, or says there are none', () => {
    expect(
      unknownsFor({
        operation: 'delete',
        cascades: [{ childSObject: 'Contact', relationshipName: 'Contacts' }],
      }).join('\n'),
    ).toContain('cascade-deletes their children in: Contact');
    expect(unknownsFor({ operation: 'delete', cascades: [] }).join('\n')).toContain(
      'no child relationships that cascade-delete',
    );
  });

  it('for an upsert, warns that the create/update split is a snapshot', () => {
    expect(unknownsFor({ operation: 'upsert', cascades: null }).join('\n')).toContain(
      'could flip one',
    );
  });
});

// --- Results -----------------------------------------------------------------

describe('normalizeDmlResults', () => {
  const two = [{ Name: 'a' }, { Name: 'b' }];

  it('reports an applied call with the ids in submission order', () => {
    const outcome = normalizeDmlResults(
      [
        { id: ID_1, success: true, errors: [] },
        { id: ID_2, success: 'true', errors: [] },
      ],
      two,
      'insert',
    );

    expect(outcome).toEqual({ applied: true, ids: [ID_1, ID_2], failures: [], rolledBackCount: 0 });
  });

  it('counts created records for an applied upsert only', () => {
    const raw = [
      { id: ID_1, success: true, created: true },
      { id: ID_2, success: true, created: false },
    ];

    expect(normalizeDmlResults(raw, two, 'upsert').createdCount).toBe(1);
    expect(normalizeDmlResults(raw, two, 'insert')).not.toHaveProperty('createdCount');
  });

  it('refuses a response that is not a list, and says not to assume nothing happened', () => {
    for (const raw of [null, undefined, {}, 'ok']) {
      const error = refusal(() => normalizeDmlResults(raw, two, 'insert'));
      expect(error.code).toBe('UPSTREAM_ERROR');
      expect(error.message).toContain('cannot tell you what was applied');
      expect(error.remediation).toContain('Do not assume the call did nothing');
    }
  });

  it('refuses a list that does not account for every submitted record', () => {
    const short = refusal(() => normalizeDmlResults([{ success: true }], two, 'update'));
    const long = refusal(() =>
      normalizeDmlResults([{ success: true }, { success: true }, { success: true }], two, 'update'),
    );

    expect(short.code).toBe('UPSTREAM_ERROR');
    expect(short.message).toContain('returned 1 result(s) for a update of 2 record(s)');
    expect(long.message).toContain('returned 3 result(s)');
  });

  it('separates the causing failures from the rolled-back consequences', () => {
    const submitted = [
      { Id: ID_1, Name: 'a' },
      { Id: ID_2, Name: '' },
    ];
    const outcome = normalizeDmlResults(
      [
        {
          success: false,
          errors: [{ statusCode: 'ALL_OR_NONE_OPERATION_ROLLED_BACK', message: 'rolled back' }],
        },
        {
          success: false,
          errors: [
            {
              statusCode: 'REQUIRED_FIELD_MISSING',
              message: 'Name is required',
              fields: ['Name', 7],
            },
          ],
        },
      ],
      submitted,
      'update',
    );

    expect(outcome.applied).toBe(false);
    expect(outcome.ids).toEqual([]);
    expect(outcome.rolledBackCount).toBe(1);
    expect(outcome.failures).toEqual([
      {
        index: 1,
        id: ID_2,
        statusCode: 'REQUIRED_FIELD_MISSING',
        message: 'Name is required',
        fields: ['Name'],
      },
    ]);
  });

  it('never reports success when a record failed without a readable error', () => {
    const outcome = normalizeDmlResults(
      [{ success: false }, { success: true, id: ID_2 }],
      two,
      'insert',
    );

    expect(outcome.applied).toBe(false);
    expect(outcome.failures).toEqual([
      {
        index: 0,
        statusCode: 'UNKNOWN',
        message: 'The org reported this record as unsuccessful but gave no reason.',
      },
    ]);
  });

  it('tolerates junk entries and fills in status and message defaults', () => {
    const outcome = normalizeDmlResults(
      [null, { success: false, errors: [null, { message: '' }] }],
      two,
      'insert',
    );

    expect(outcome.applied).toBe(false);
    expect(outcome.failures).toEqual([
      {
        index: 0,
        statusCode: 'UNKNOWN',
        message: 'The org reported this record as unsuccessful but gave no reason.',
      },
      { index: 1, statusCode: 'UNKNOWN', message: 'The org gave no message for this failure.' },
    ]);
  });
});
