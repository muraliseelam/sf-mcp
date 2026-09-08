/**
 * Tool registration and tier filtering. DESIGN.md §8.1.
 *
 * A tool above the enabled tier is **not registered at all** — it never appears
 * in `tools/list`. Two reasons, both load-bearing:
 *
 *  - an unavailable tool in the list is wasted context in *every* request, and
 *  - a model that cannot see a tool cannot try to talk its way into it.
 *
 * What it does *not* do is leave the model guessing: the omission is stated in
 * the server `instructions` (§9.5), so the model can say "write tools are off;
 * restart with --allow-write" rather than inventing a tool that is not there.
 */

import type { ZodRawShape } from 'zod';

import { isTierEnabled, type SafetyTier } from '../safety/tiers.js';

/**
 * Minimal shape of the MCP server's registration method.
 *
 * Declared here rather than importing the SDK's concrete type so the registry is
 * testable with a plain recording object, and so an SDK signature change breaks
 * one adapter instead of every test.
 */
export interface ToolRegistrationTarget {
  registerTool(
    name: string,
    config: { title?: string; description: string; inputSchema?: ZodRawShape },
    /**
     * `extra` is typed `unknown` rather than as the SDK's `RequestHandlerExtra`
     * on purpose. This interface exists so the registry can be tested against a
     * plain recording object; pinning the SDK's own type here would drag its
     * whole request-context generic into every test, and an SDK signature change
     * would break registration at compile time for no gain. What we actually
     * need from it — a progress token, a notification sender, an abort signal —
     * is narrowed at runtime by {@link toInvocation}, which is honest about the
     * fact that this value comes from outside our types.
     */
    handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>,
  ): void;
}

/**
 * MCP tool handler. Args are validated against the schema before it is called.
 *
 * The second parameter is optional so a caller that has no request context —
 * a test, a resource, the harness — can invoke a tool with arguments alone.
 */
export type ToolHandler = (
  args: Record<string, unknown>,
  invocation?: ToolInvocation,
) => Promise<ToolResult> | ToolResult;

/** One progress report from a long-running tool. */
export interface ProgressUpdate {
  /** Monotonic; MCP requires each report to exceed the previous one. */
  progress: number;
  total?: number;
  message?: string;
}

export type ProgressReporter = (update: ProgressUpdate) => void;

/** What a tool learns about the request it is serving. */
export interface ToolInvocation {
  /** Aborted when the client cancels. Poll loops stop waiting on it. */
  signal?: AbortSignal | undefined;
  /** Sends one progress notification. A no-op when the client asked for none. */
  reportProgress: ProgressReporter;
}

/**
 * Notifications one tool call may send.
 *
 * Progress is an output channel, and this server has exactly one rule about
 * output channels: they are bounded. A poll loop under the 120-second ceiling
 * makes at most seven checks, so sixteen is already slack — but the cap is here
 * rather than implied by the caller, because "the caller only calls it a few
 * times" is not a bound.
 */
export const MAX_PROGRESS_NOTIFICATIONS = 16;

/** Longest progress message, in characters. Same reasoning as the cap above. */
export const MAX_PROGRESS_MESSAGE_CHARS = 200;

/** A reporter that does nothing, for callers with no request context. */
export const NO_PROGRESS: ProgressReporter = () => undefined;

export const INERT_INVOCATION: ToolInvocation = { reportProgress: NO_PROGRESS };

interface ProgressNotification {
  method: 'notifications/progress';
  params: {
    progressToken: string | number;
    progress: number;
    total?: number;
    message?: string;
  };
}

interface NarrowedExtra {
  signal: AbortSignal | undefined;
  progressToken: string | number | undefined;
  sendNotification: ((notification: ProgressNotification) => Promise<void>) | undefined;
}

/**
 * Narrows whatever the SDK handed us into the three things a tool can use.
 *
 * Written as runtime checks rather than a cast because this value genuinely
 * comes from outside our type system, and a cast would be a claim we cannot
 * back. Anything missing simply yields an inert invocation — a tool must work
 * identically for a client that asked for no progress, which is most of them.
 */
export function toInvocation(extra: unknown): ToolInvocation {
  const narrowed = narrowExtra(extra);
  const { progressToken, sendNotification } = narrowed;
  if (progressToken === undefined || sendNotification === undefined) {
    return { signal: narrowed.signal, reportProgress: NO_PROGRESS };
  }

  let sent = 0;
  let disabled = false;

  return {
    signal: narrowed.signal,
    reportProgress: (update) => {
      if (disabled || sent >= MAX_PROGRESS_NOTIFICATIONS) return;
      sent += 1;

      const message = update.message?.slice(0, MAX_PROGRESS_MESSAGE_CHARS);
      const notification: ProgressNotification = {
        method: 'notifications/progress',
        params: {
          progressToken,
          progress: update.progress,
          ...(update.total === undefined ? {} : { total: update.total }),
          ...(message === undefined ? {} : { message }),
        },
      };

      // Fire-and-forget, and the second place in this server where a failure is
      // dropped rather than surfaced (the first is telemetry, §11 row 22). A
      // progress notification is advisory: a transport that cannot carry it
      // cannot carry the tool result either, so the failure announces itself
      // through the call the client is actually waiting on. The reporter latches
      // off after one failure instead of retrying into a dead transport, and an
      // unhandled rejection here would take the process down.
      void sendNotification(notification).catch((cause: unknown) => {
        disabled = true;
        void cause;
      });
    },
  };
}

function narrowExtra(extra: unknown): NarrowedExtra {
  const empty: NarrowedExtra = {
    signal: undefined,
    progressToken: undefined,
    sendNotification: undefined,
  };
  if (typeof extra !== 'object' || extra === null) return empty;

  const record = extra as Record<string, unknown>;
  const meta = record['_meta'];
  const rawToken =
    typeof meta === 'object' && meta !== null
      ? (meta as Record<string, unknown>)['progressToken']
      : undefined;
  const send = record['sendNotification'];
  const signal = record['signal'];

  return {
    signal: signal instanceof AbortSignal ? signal : undefined,
    progressToken:
      typeof rawToken === 'string' || typeof rawToken === 'number' ? rawToken : undefined,
    sendNotification:
      typeof send === 'function'
        ? (send as (notification: ProgressNotification) => Promise<void>).bind(extra)
        : undefined,
  };
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  /**
   * The MCP result type is open — clients may carry extra members such as
   * `_meta`. The index signature is what makes this assignable to the SDK's own
   * result type; without it `registerTool` rejects every handler we write.
   */
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  tier: SafetyTier;
  title?: string;
  /**
   * The model-facing description. This is the API, not documentation — see
   * §9.1. It is reviewed like code and asserted against a checklist by test.
   */
  description: string;
  inputSchema?: ZodRawShape;
  handler: ToolHandler;
}

export interface RegistrationOutcome {
  registered: readonly string[];
  /** Names withheld, with the tier that would enable each. */
  withheld: readonly { name: string; tier: SafetyTier }[];
}

export interface RegistrationPlan {
  /** Tools at or below the enabled tier, in catalog order. */
  toRegister: readonly ToolDefinition[];
  /** Names withheld, with the tier that would enable each. */
  withheld: readonly { name: string; tier: SafetyTier }[];
}

/**
 * Decides what will be registered, without registering anything.
 *
 * Separate from the act because `instructions` must name the withheld tools and
 * is needed at server *construction*, before any tool can be registered.
 * Deriving both from one plan is what stops the instruction text and the actual
 * tool list from drifting apart.
 */
export function planRegistration(
  catalog: readonly ToolDefinition[],
  maxTier: SafetyTier,
): RegistrationPlan {
  assertUniqueNames(catalog);

  const toRegister: ToolDefinition[] = [];
  const withheld: { name: string; tier: SafetyTier }[] = [];

  for (const tool of catalog) {
    if (isTierEnabled(tool.tier, maxTier)) {
      toRegister.push(tool);
    } else {
      withheld.push({ name: tool.name, tier: tool.tier });
    }
  }

  return { toRegister, withheld };
}

/** Applies a plan to a server. */
export function registerTools(
  target: ToolRegistrationTarget,
  plan: RegistrationPlan,
): RegistrationOutcome {
  const registered: string[] = [];

  for (const tool of plan.toRegister) {
    target.registerTool(
      tool.name,
      {
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.description,
        ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
      },
      // The one adapter between the SDK's request context and ours. Every tool
      // gets an invocation, and a tool that ignores it behaves exactly as it did
      // before progress existed.
      async (args, extra) => tool.handler(args, toInvocation(extra)),
    );
    registered.push(tool.name);
  }

  return { registered, withheld: plan.withheld };
}

/**
 * A duplicate name would silently shadow one tool with another, and which one
 * won would depend on catalog order. Fail loudly at startup instead.
 */
function assertUniqueNames(catalog: readonly ToolDefinition[]): void {
  const seen = new Set<string>();
  for (const tool of catalog) {
    if (seen.has(tool.name)) {
      throw new Error(
        `Tool catalog contains two tools named "${tool.name}". Names must be unique, or registration order would decide which one the model can call.`,
      );
    }
    seen.add(tool.name);
  }
}

/**
 * The catalog is built per server from a `ToolContext` — see `tools/index.ts`.
 *
 * It is not a module-level constant because every tool closes over an org
 * provider, caches and a clock, and a constant would have to reach for those
 * from module scope. `registerTools` above stays pure over whatever catalog it
 * is handed, which is what lets tier filtering be tested against fixture
 * catalogs rather than against nine real tools.
 */
