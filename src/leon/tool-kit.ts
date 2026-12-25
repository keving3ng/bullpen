import type { DatabaseSync } from 'node:sqlite';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { KegError } from '../clients/keg.js';
import type { KegClient } from '../clients/keg.js';
import type { KegPrototypesClient } from '../clients/keg-prototypes.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import type { AuthCutover } from '../creator-auth.js';
import type { MemoryAccess } from '../memory/areas.js';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import type { SecretStoreHealth } from '../secret-store-health.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { TicketStartGate } from '../ticket-starts.js';
import type { Pacer } from '../usage/pacer.js';
import { fenceUntrusted } from '../untrusted.js';
import type { TurnContext } from './turn-context.js';

export const LEON_ACTOR = 'leon';

/** The SDK does not re-export MCP's CallToolResult; derive it from the handler type. */
type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface LeonToolDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: ProjectConfig[];
  /** Workbench client acting as agent `bullpen-leon`. */
  workbench: WorkbenchClient;
  keg: KegClient;
  /** Keg's bullpen self-deploys created at or after an ISO time (read with the minter token); read by self_deploy_status. */
  selfDeploys: (sinceIso: string) => Promise<KegSelfDeployRow[]>;
  /** The secret store's health (never a secret); read by secret_store_status. */
  secretStoreHealth: () => Promise<SecretStoreHealth>;
  /** The clock for look-back windows (self_deploy_status); defaults to the system clock. */
  now?: () => Date;
  supervisor: Pick<Supervisor, 'dispatch' | 'stop' | 'message' | 'activeRuns'>;
  /** The notifier: the only way a message reaches Kevin. Throws when the send fails. */
  notify: (notice: Notice) => Promise<NotifyResult>;
  /** The running turn's origin (who started it); never taken from tool input. */
  turn: Pick<TurnContext, 'current' | 'startedAt'>;
  /** Subscription usage pacer, read by usage_status. */
  pacer: Pick<Pacer, 'status'> & Partial<Pick<Pacer, 'setFiveHourTarget'>>;
  /** BULLPEN_TZ: shown to Kevin in the text of a proposed job, so he sees when it will run. */
  tz: string;
  /** BULLPEN_SELF_TRUSTED_CREATORS: extra Workbench creators trusted for Bullpen self-improvement tickets. */
  selfTrustedCreators: string[];
  /** Workbench's auth cutover (BENCH-85) for the self-ticket trust check; never throws (src/creator-auth.ts). */
  authCutover: () => Promise<AuthCutover>;
  /** The memory areas: Leon's own through no-follow fs ops, coord areas only through coordExec as coord. */
  memory: MemoryAccess;
  /** Kevin's keg-stamper decisions on starting protected projects' tickets (BULLPEN-74). */
  ticketStarts: Pick<TicketStartGate, 'status'>;
  /** BULLPEN_ACT_THEN_TELL=on (BULLPEN-127): Leon has act_and_tell and a reviewer deadlock is not asked. Absent or false: neither. */
  actThenTell?: boolean;
  /** BULLPEN_TICKET_PRIORITY=on (BULLPEN-150): create_ticket and update_ticket accept a priority. Absent or false: a given priority is refused. */
  ticketPriority?: boolean;
  /** BULLPEN_USAGE_TARGET=on (BULLPEN-146): Leon has set_usage_target. Absent or false: no such tool. */
  usageTarget?: boolean;
  /** BULLPEN_USAGE_OVERRIDE=on (BULLPEN-149): offer_usage_override, tap and "those" overrides, and "sprint until". Absent or false: none. */
  usageOverride?: boolean;
  /** BULLPEN_RUNTIME_SETTINGS=on (BULLPEN-145): Leon has runtime_settings. Absent or false: no such tool. */
  runtimeSettings?: boolean;
  /** BULLPEN-159: the backup-billing line (API credit and OpenRouter: switch and this month's spend). Absent (tests): null. */
  failoverLine?: () => string;
  /** Keg's prototype API; absent (tests): no prototype tools. */
  prototypes?: Pick<KegPrototypesClient, 'request' | 'drop'>;
}

/** A tool body returns the text shown to Leon, or throws; the wrapper turns throws into tool errors. */
type ToolBody<S extends z.ZodRawShape> = (input: z.output<z.ZodObject<S>>) => Promise<string>;

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text: `error: ${text}` }], isError: true };
}

/** Workbench and Keg errors can carry server-supplied text, so Leon sees them fenced. */
function messageOf(error: unknown): string {
  if (error instanceof WorkbenchError) return fenceUntrusted('workbench', error.message);
  if (error instanceof KegError) return fenceUntrusted('keg', error.message);
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wraps a typed tool body so the SDK handler never throws: it logs a `tool_use` event,
 * validates the input against the shape, and converts any failure into an `isError` result
 * plus an `error` event. Text is redacted before it reaches the model.
 */
export function defineTool<S extends z.ZodRawShape>(
  deps: LeonToolDeps,
  name: string,
  description: string,
  shape: S,
  body: ToolBody<S>,
): SdkMcpToolDefinition {
  const schema = z.object(shape);
  return {
    name,
    description,
    inputSchema: shape,
    handler: async (args: unknown): Promise<CallToolResult> => {
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'tool_use', payload: { name } });
      try {
        const input = schema.parse(args);
        return textResult(deps.redactor.redact(await body(input)));
      } catch (error) {
        const message = deps.redactor.redact(messageOf(error));
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { tool: name, message } });
        return errorResult(message);
      }
    },
  };
}

/** Fetches a ticket and throws unless it belongs to one of the managed projects' Workbench projects. */
export async function requireManagedTicket(deps: LeonToolDeps, id: string): Promise<WorkbenchTicket> {
  const ticket = await deps.workbench.getTicket(id);
  const managed = deps.projects.some((project) => project.workbenchProject === ticket.projectId);
  if (!managed) throw new Error(`ticket ${id} is not in a managed project (Workbench project ${fenceUntrusted('workbench', ticket.projectId)})`);
  return ticket;
}

/** Maps a Bullpen project name to its config; throws a message listing the known names. */
export function resolveProject(projects: ProjectConfig[], name: string): ProjectConfig {
  const project = projects.find((candidate) => candidate.name === name);
  if (project !== undefined) return project;
  const known = projects.map((candidate) => candidate.name).join(', ');
  throw new Error(`unknown project "${name}"; known projects: ${known}`);
}
