/**
 * The shapes every tool result is made of. DESIGN.md §4.
 *
 * Nothing in this server returns a bare blob: a caller can always read how much
 * was withheld and why, from the same object that carried the data.
 */

/**
 * Every tool result carries its own truncation story. `truncation` is
 * non-optional on purpose — `null` means "nothing was withheld", and a missing
 * field would mean "nobody thought about it".
 */
export interface Envelope<T> {
  data: T;
  meta: EnvelopeMeta;
}

export interface EnvelopeMeta {
  org: OrgSummary;
  truncation: TruncationNote | null;
  /** API calls consumed by this tool call. */
  apiCalls: number;
  limitsRemaining?: { apiRequests: { used: number; max: number } };
}

export interface OrgSummary {
  alias: string;
  username: string;
  instanceUrl: string;
  isProduction: boolean;
  /** True when production could not be determined and was assumed. §8.2. */
  assumedProduction: boolean;
}

export const TRUNCATION_REASONS = [
  'row-cap',
  'token-budget',
  'field-cap',
  'component-cap',
] as const;
export type TruncationReason = (typeof TRUNCATION_REASONS)[number];

export interface TruncationNote {
  returned: number;
  /**
   * `'unknown'` when the upstream API cannot give a total — Metadata API
   * listings, for one. We say `unknown` rather than inventing a number.
   */
  withheld: number | 'unknown';
  reason: TruncationReason;
  /** Opaque continuation token; pass back as `cursor`. `null` when exhausted. */
  cursor: string | null;
  /** Model-facing next step, e.g. "Add a WHERE clause or pass cursor". */
  hint: string;
}

export interface OrgIdentity {
  orgId18: string;
  isSandbox: boolean;
  trialExpirationDate: string | null;
  organizationType: string;
  instanceName: string;
  /** `!isSandbox && trialExpirationDate === null`. See §8.2. */
  isProduction: boolean;
  /** True when identity could not be determined and production was assumed. */
  assumedProduction: boolean;
}

// --- Change plans (Tier 2 machinery; no Tier 2 tool ships in v1, Q1) ---------

export const CHANGE_PLAN_KINDS = ['deploy', 'apex-test', 'anonymous-apex', 'dml'] as const;
export type ChangePlanKind = (typeof CHANGE_PLAN_KINDS)[number];

export const CHANGE_VERBS = ['create', 'update', 'delete', 'execute', 'enqueue'] as const;
export type ChangeVerb = (typeof CHANGE_VERBS)[number];

export interface ChangeEffect {
  verb: ChangeVerb;
  /** e.g. `"ApexClass:AccountService"`. */
  target: string;
  detail?: string;
}

/** Returned by every mutating tool before it does anything. §8.5. */
export interface ChangePlan {
  kind: ChangePlanKind;
  targetOrg: { alias: string; orgId18: string; isProduction: boolean };
  /** One line, readable by both a human and a model. */
  summary: string;
  /** Itemised, never elided — a plan that hides an effect is not a plan. */
  effects: ChangeEffect[];
  reversible: boolean;
  requiresProductionFlag: boolean;
  confirmationToken: string;
  /** ISO-8601, issue time + 5 minutes. */
  expiresAt: string;
}
