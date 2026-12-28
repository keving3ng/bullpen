import { randomUUID } from 'node:crypto';
import type { QuestionCheck } from '../question-check.js';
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
import { TOOL_END_KIND, toolEndPayload } from '../store/tool-end.js';
import type { FinishedToolCall } from '../store/tool-end.js';
import type { Redactor } from '../store/redact.js';
import type { TicketStartGate } from '../ticket-starts.js';
import type { Pacer } from '../usage/pacer.js';
import { errorMessage } from '../errors.js';
import { fenceUntrusted } from '../untrusted.js';
import type { TurnContext } from './turn-context.js';

export const LEON_ACTOR = 'leon';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface LeonToolDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  keg: KegClient;
  selfDeploys: (sinceIso: string) => Promise<KegSelfDeployRow[]>;
  secretStoreHealth: () => Promise<SecretStoreHealth>;
  now?: () => Date;
  supervisor: Pick<Supervisor, 'dispatch' | 'stop' | 'message' | 'activeRuns'>;
  notify: (notice: Notice) => Promise<NotifyResult>;
  turn: Pick<TurnContext, 'current' | 'startedAt'>;
  questionCheck: QuestionCheck;
  pacer: Pick<Pacer, 'status'> & Partial<Pick<Pacer, 'setFiveHourTarget'>>;
  tz: string;
  selfTrustedCreators: string[];
  authCutover: () => Promise<AuthCutover>;
  memory: MemoryAccess;
  ticketStarts: Pick<TicketStartGate, 'status'>;
  actThenTell?: boolean;
  ticketPriority?: boolean;
  usageTarget?: boolean;
  usageOverride?: boolean;
  runtimeSettings?: boolean;
  failoverLine?: () => string;
  prototypes?: Pick<KegPrototypesClient, 'request' | 'drop'>;
}

type ToolBody<S extends z.ZodRawShape> = (input: z.output<z.ZodObject<S>>) => Promise<string>;

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text: `error: ${text}` }], isError: true };
}

function messageOf(error: unknown): string {
  if (error instanceof WorkbenchError) return fenceUntrusted('workbench', error.message);
  if (error instanceof KegError) return fenceUntrusted('keg', error.message);
  return error instanceof Error ? error.message : String(error);
}

function recordToolEnd(deps: LeonToolDeps, call: Omit<FinishedToolCall, 'launchOnly'>): void {
  try {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: TOOL_END_KIND, payload: toolEndPayload({ ...call, launchOnly: false }) });
  } catch (error) {
    process.stderr.write(`bullpen: ${call.name} duration not recorded: ${deps.redactor.redact(errorMessage(error))}\n`);
  }
}

export function defineTool<S extends z.ZodRawShape>(
  deps: LeonToolDeps,
  name: string,
  description: string,
  shape: S,
  body: ToolBody<S>,
): SdkMcpToolDefinition {
  const schema = z.object(shape);
  const clock = (): number => (deps.now?.() ?? new Date()).getTime();
  const run = async (args: unknown): Promise<CallToolResult> => {
    try {
      const input = schema.parse(args);
      return textResult(deps.redactor.redact(await body(input)));
    } catch (error) {
      const message = deps.redactor.redact(messageOf(error));
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { tool: name, message } });
      return errorResult(message);
    }
  };
  return {
    name,
    description,
    inputSchema: shape,
    handler: async (args: unknown): Promise<CallToolResult> => {
      const toolId = randomUUID();
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'tool_use', payload: { name, toolId } });
      const startedAtMs = clock();
      const result = await run(args);
      recordToolEnd(deps, { name, toolId, durationMs: Math.max(0, clock() - startedAtMs), failed: result.isError === true });
      return result;
    },
  };
}

export async function requireManagedTicket(deps: LeonToolDeps, id: string): Promise<WorkbenchTicket> {
  const ticket = await deps.workbench.getTicket(id);
  const managed = deps.projects.some((project) => project.workbenchProject === ticket.projectId);
  if (!managed) throw new Error(`ticket ${id} is not in a managed project (Workbench project ${fenceUntrusted('workbench', ticket.projectId)})`);
  return ticket;
}

export function resolveProject(projects: ProjectConfig[], name: string): ProjectConfig {
  const project = projects.find((candidate) => candidate.name === name);
  if (project !== undefined) return project;
  const known = projects.map((candidate) => candidate.name).join(', ');
  throw new Error(`unknown project "${name}"; known projects: ${known}`);
}
