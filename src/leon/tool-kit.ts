import type { KevinDecisionRecorder } from '../kevin-decision-record.js';
import type { QuestionCheck } from '../question-check.js';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { KegError } from '../clients/keg.js';
import type { KegClient } from '../clients/keg.js';
import type { KegPrototypesClient } from '../clients/keg-prototypes.js';
import type { Bounded } from '../clients/bounded.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { errorMessage } from '../errors.js';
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
import { finishedCall, TOOL_END_EVENT, unfinishedCall } from '../store/tool-calls.js';
import type { TicketStartGate } from '../ticket-starts.js';
import type { Pacer } from '../usage/pacer.js';
import { fenceUntrusted } from '../untrusted.js';
import type { TurnContext } from './turn-context.js';

export const LEON_ACTOR = 'leon';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface LeonToolDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  recordKevinDecision?: KevinDecisionRecorder;
  keg: KegClient;
  selfDeploys: (sinceIso: string) => Promise<Bounded<KegSelfDeployRow>>;
  secretStoreHealth: () => Promise<SecretStoreHealth>;
  now?: () => Date;
  supervisor: Pick<Supervisor, 'dispatch' | 'stop' | 'message' | 'activeRuns'>;
  notify: (notice: Notice) => Promise<NotifyResult>;
  turn: Pick<TurnContext, 'current' | 'startedAt' | 'onEnd'>;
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

function startCall(deps: LeonToolDeps, name: string): (failed: boolean) => void {
  const call = { callId: randomUUID(), name };
  const startedAtMs = performance.now();
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'tool_use', payload: call });
  const record = (payload: Record<string, unknown>): void => {
    try {
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: TOOL_END_EVENT, payload });
    } catch (error) {
      process.stderr.write(`bullpen: end of Leon's ${name} call not recorded: ${deps.redactor.redact(errorMessage(error))}\n`);
    }
  };
  let open = true;
  const forget = deps.turn.onEnd(() => {
    open = false;
    record(unfinishedCall(call));
  });
  return (failed) => {
    if (!open) return;
    forget();
    record(finishedCall(call, performance.now() - startedAtMs, failed));
  };
}

export type OwnerAction =
  | 'start'
  | 'usage_override'
  | 'queue'
  | 'release_blocked'
  | 'hold'
  | 'rehold'
  | 'release_hold'
  | 'hand_off'
  | 'send_brief'
  | 'close'
  | 'p0'
  | 'reopen'
  | 'direct_directive'
  | 'usage_target'
  | 'propose_bot'
  | 'propose_prototype'
  | 'drop_prototype';

export type OwnerWord = 'none' | OwnerAction | readonly OwnerAction[];

interface ToolGate {
  ownerWord: OwnerWord;
}

const declaredOwnerWords = new WeakMap<SdkMcpToolDefinition, OwnerWord>();

export function ownerWordOf(tool: SdkMcpToolDefinition): OwnerWord | undefined {
  return declaredOwnerWords.get(tool);
}

export function defineTool<S extends z.ZodRawShape>(
  deps: LeonToolDeps,
  name: string,
  gate: ToolGate,
  description: string,
  shape: S,
  body: ToolBody<S>,
): SdkMcpToolDefinition {
  const schema = z.object(shape);
  const tool: SdkMcpToolDefinition = {
    name,
    description,
    inputSchema: shape,
    handler: async (args: unknown): Promise<CallToolResult> => {
      const endCall = startCall(deps, name);
      try {
        const input = schema.parse(args);
        const result = textResult(deps.redactor.redact(await body(input)));
        endCall(false);
        return result;
      } catch (error) {
        endCall(true);
        const message = deps.redactor.redact(messageOf(error));
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { tool: name, message } });
        return errorResult(message);
      }
    },
  };
  declaredOwnerWords.set(tool, gate.ownerWord);
  return tool;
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
