/**
 * Public surface, for anyone embedding the server rather than spawning it.
 *
 * Kept explicit rather than `export *`: what is exported here is what other
 * people can depend on, and widening that by accident is how a patch release
 * becomes a breaking one.
 */

export {
  buildServer,
  SERVER_NAME,
  type BuiltServer,
  type ServerDeps,
} from './server/createServer.js';
export {
  planRegistration,
  registerTools,
  V1_TOOL_CATALOG,
  type RegistrationOutcome,
  type RegistrationPlan,
  type ToolDefinition,
  type ToolHandler,
  type ToolRegistrationTarget,
  type ToolResult,
} from './server/registry.js';
export { buildInstructions, type InstructionsInput } from './server/instructions.js';

export {
  parseConfig,
  ConfigError,
  DEFAULT_MAX_RESPONSE_TOKENS,
  MIN_MAX_RESPONSE_TOKENS,
  MAX_MAX_RESPONSE_TOKENS,
  type ServerConfig,
  type TelemetryConfig,
  type TransportConfig,
} from './config.js';

export { SfMcpError, isSfMcpError, SF_MCP_ERROR_CODES, type SfMcpErrorCode } from './errors.js';

export { SafetyTier, SAFETY_TIERS, flagForTier, isTierEnabled, tierName } from './safety/tiers.js';
export {
  assertProductionWriteAllowed,
  assertTierAllowed,
  computeConfirmationToken,
  createChangePlan,
  createProcessNonce,
  verifyConfirmation,
  CONFIRMATION_TTL_MS,
  type PlanInput,
  type WriteGateDeps,
} from './safety/writeGate.js';

export {
  BudgetedWriter,
  estimateTokens,
  estimateTokensFromBytes,
  utf8Bytes,
  BYTES_PER_TOKEN,
  type BudgetedWriterOptions,
} from './context/budget.js';
export {
  issueCursor,
  parseCursor,
  orgFingerprint,
  paramsHash,
  canonicalJson,
  CURSOR_MAX_AGE_MS,
  CURSOR_VERSION,
  type CursorKind,
  type CursorStateByKind,
} from './context/cursor.js';

export {
  guardSoql,
  clampMaxRows,
  escapeSoqlString,
  formatBindValue,
  DEFAULT_MAX_ROWS,
  HARD_MAX_ROWS,
  type Binds,
  type BindValue,
  type GuardedQuery,
} from './soql/guard.js';
export { lex, SoqlLexError, type Token, type TokenKind } from './soql/lexer.js';

export {
  parseFlow,
  KNOWN_ELEMENT_KINDS,
  type FlowGraph,
  type FlowNode,
  type FlowConnector,
} from './flow/parse.js';
export {
  explainFlow,
  DEFAULT_MAX_STEPS,
  type FlowExplanation,
  type FlowStep,
  type FlowTransition,
} from './flow/explain.js';

export {
  resolveOrg,
  type AuthorizedOrg,
  type ResolveOrgInput,
  type ResolvedOrg,
} from './salesforce/orgResolution.js';
export {
  assumedProductionIdentity,
  resolveOrgIdentity,
  toOrgIdentity,
  ORGANIZATION_QUERY,
  type OrganizationRow,
} from './salesforce/orgIdentity.js';
export type {
  OrgConnection,
  OrgProvider,
  QueryResult,
  ResolvedConnection,
} from './salesforce/orgProvider.js';
export { createSalesforceOrgProvider } from './salesforce/salesforceOrgProvider.js';

export {
  createTelemetry,
  BatchingTelemetry,
  NoopTelemetry,
  PrintingTelemetry,
  type Telemetry,
  type TelemetryDeps,
} from './telemetry/telemetry.js';
export {
  buildEvent,
  bucketDuration,
  hashOrg,
  serializeEvent,
  TELEMETRY_FIELDS,
  type TelemetryEvent,
  type BuildEventInput,
} from './telemetry/events.js';
export { resolveInstallId, type InstallIdDeps } from './telemetry/installId.js';

export type {
  ChangeEffect,
  ChangePlan,
  ChangePlanKind,
  Envelope,
  EnvelopeMeta,
  OrgIdentity,
  OrgSummary,
  TruncationNote,
  TruncationReason,
} from './types.js';
