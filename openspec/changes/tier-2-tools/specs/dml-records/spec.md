## Purpose

Lets a model insert, update, delete or upsert a bounded set of Salesforce records in one
atomic call, behind a preview that states what each record is now and what it would become.

## ADDED Requirements

### Requirement: A DML call is atomic and capped at 200 records

`dml_records` SHALL apply all of its records or none of them, in a single call, and SHALL
refuse more than 200 records with `INVALID_ARGUMENT` naming the submitted count and the cap.

200 is the sObject Collections API's own atomicity boundary: one call of at most 200 records
is all-or-nothing, and anything above it would have to be split into calls that could
partially succeed. A partial DML reported as a success is the worst outcome this tool can
produce, so the cap is a refusal rather than a split.

#### Scenario: Over the cap refused

- **WHEN** 201 records are submitted
- **THEN** the call fails with `INVALID_ARGUMENT` naming 201 and the cap of 200
- **AND** the remediation says to submit the records in batches of at most 200
- **AND** no confirmation token is issued and the org receives no write call

#### Scenario: Failure applies nothing

- **WHEN** a confirmed call is made and the org rejects one of the records
- **THEN** the result reports the call as failed
- **AND** it states that no record was applied
- **AND** it names which records the org objected to and why

### Requirement: The preview resolves the org's current state

For `update`, `delete` and `upsert`, the plan SHALL be computed against the records as they
exist in the org at preview time. An `update` effect SHALL state the current value and the
proposed value of every field it would set. A `delete` effect SHALL identify the record by
more than its id where the object has a name field.

Because the current state is part of the plan, a record that changes between preview and
confirmation SHALL invalidate the confirmation.

#### Scenario: Update preview shows before and after

- **WHEN** an update of `Amount` to 500 is previewed for a record whose `Amount` is 100
- **THEN** the effect for that record states both 100 and 500

#### Scenario: Record changed between preview and confirmation

- **WHEN** a record's field changes in the org after a preview and before the token is presented
- **THEN** the confirmed call fails with `CONFIRMATION_MISMATCH`
- **AND** the org receives no write call

#### Scenario: Missing record refused at preview

- **WHEN** an `update` or `delete` names an id the org does not return
- **THEN** the call fails with `NOT_FOUND` naming the missing ids
- **AND** no confirmation token is issued

### Requirement: An upsert preview classifies every record

For `upsert`, the plan SHALL state, per record, whether it currently resolves to an insert or
an update, determined by looking the external id up in the org. The plan SHALL also state
that a concurrent change between preview and execution could change that classification.

#### Scenario: Mixed upsert classified

- **WHEN** an upsert of three records is previewed and one external id already exists
- **THEN** one effect is a create and two are updates, or the reverse as the org's data
  dictates, each naming the record it refers to
- **AND** the plan states that the classification is as of preview time

### Requirement: An operation that cannot be described completely is refused

`dml_records` SHALL reject any input whose effect it cannot state in full. Field values SHALL
be primitives — string, number, boolean or null. Nested objects, arrays and relationship
traversals SHALL be rejected with `INVALID_ARGUMENT` naming the offending field.

#### Scenario: Nested value refused

- **WHEN** a record sets a field to an object or an array
- **THEN** the call fails with `INVALID_ARGUMENT` naming the field and the record's position
- **AND** the remediation states that only primitive field values are accepted

#### Scenario: Object or field name not an identifier

- **WHEN** the object name or any field name is not a valid Salesforce API identifier
- **THEN** the call fails with `INVALID_ARGUMENT` naming it
- **AND** no query and no write is issued against the org

### Requirement: The preview names what it cannot know

A plan SHALL state explicitly which consequences it has not predicted: triggers, flows,
validation rules, roll-up recalculation, sharing recalculation, and the records cascade-deleted
alongside a parent.

For a `delete`, the plan SHALL name the child relationships that cascade, taken from the
object's describe, and SHALL say when it could not read them rather than implying there are none.

#### Scenario: Delete names cascading relationships

- **WHEN** a delete of an object with cascade-deleting children is previewed
- **THEN** the plan names those child relationships
- **AND** it states that the individual child records are not enumerated

#### Scenario: Describe unavailable

- **WHEN** the describe needed to determine cascade relationships fails
- **THEN** the plan states that cascade-delete children could not be determined
- **AND** the plan does not imply that there are none

### Requirement: A hostile org response does not produce a wrong answer

The tool SHALL tolerate a DML response that is null, not an array, shorter than the records
submitted, or contains entries with missing or wrongly-typed members, and SHALL NOT report
success for a record the org did not confirm.

#### Scenario: Short result array

- **WHEN** three records are submitted and the org returns two results
- **THEN** the call fails with `UPSTREAM_ERROR` stating that the org's response did not
  account for every record
- **AND** it does not report two successes
