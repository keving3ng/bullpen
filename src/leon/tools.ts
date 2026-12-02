import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { standingRuleNotice } from '../directive-notice.js';
import { listDirectives, proposeStandingDirective, recordDirectDirective } from '../directives.js';
import type { Directive } from '../directives.js';
import { appendEvent } from '../store/events.js';
import { fenceUntrusted } from '../untrusted.js';
import type { PacerDecision, UsageStatus } from '../usage/pacer.js';
import type { WindowReading } from '../usage/readings.js';
import { defineTool, LEON_ACTOR, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildRunTools } from './tools-runs.js';
import { buildTicketTools } from './tools-tickets.js';

export type { LeonToolDeps } from './tool-kit.js';

export const CREATE_DIRECTIVE_SHAPE = {
  kind: z.enum(['direct', 'standing'])
    .describe('direct: a one-off ask from Kevin (only while handling his message); standing: a durable rule, proposed for his /approve'),
  text: z.string().min(1),
};

const MAX_NOTIFY_TEXT_LENGTH = 1000;
const DIRECT_NEEDS_KEVIN = 'a direct directive can only be recorded while handling a message from Kevin; this turn was not started by him';

type CreateDirectiveInput = z.output<z.ZodObject<typeof CREATE_DIRECTIVE_SHAPE>>;

export const LIST_DIRECTIVES_SHAPE = {
  active_only: z.boolean().default(true),
};

export const SERVICE_STATUS_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
};

export const ASK_KEVIN_SHAPE = {
  question: z.string().min(1),
};

export const USAGE_STATUS_SHAPE = {};

/** Only these may be raised by Leon: every other kind is sent by code or by Kevin's own turn. */
export const NOTIFY_KEVIN_SHAPE = {
  category: z.enum(['exception', 'rule_fired']).describe('exception: something broke or needs Kevin; rule_fired: a standing rule did something'),
  ref: z.string().min(1).describe('Stable id of what this is about (e.g. a ticket id); repeats within 24 h are dropped'),
  text: z.string().min(1).max(MAX_NOTIFY_TEXT_LENGTH),
};

/** An inactive directive (unapproved proposal or revoked) is not Kevin's authority: its text is fenced. */
function directiveForLeon(directive: Directive): Directive {
  if (directive.active) return directive;
  return { ...directive, text: fenceUntrusted('directive', directive.text) };
}

/** Kind direct: active only when the turn's origin (never the tool input) is Kevin's Telegram message. */
function createDirect(deps: LeonToolDeps, text: string): string {
  const origin = deps.turn.current();
  if (origin.kind !== 'kevin_telegram') {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'create_directive', reason: DIRECT_NEEDS_KEVIN } });
    return `refused: ${DIRECT_NEEDS_KEVIN}`;
  }
  const source = { messageId: origin.messageId, text: origin.text };
  return JSON.stringify(recordDirectDirective(deps.db, deps.redactor, text, source));
}

/** Kind standing: always stored inactive; Bullpen (not Leon) asks Kevin to /approve it. */
async function proposeStanding(deps: LeonToolDeps, text: string): Promise<string> {
  const directive = proposeStandingDirective(deps.db, deps.redactor, text);
  const pending = `Standing rule #${directive.id} is proposed and inactive. It takes effect only when Kevin replies /approve ${directive.id}.`;
  try {
    await deps.notify({ kind: 'approval_request', text: standingRuleNotice(directive.id, text) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', directive: directive.id, payload: { stage: 'standing_notice', message } });
    return `${pending} Bullpen could not send Kevin the approval request; tell him to reply /approve ${directive.id}.`;
  }
  return `${pending} Bullpen has sent Kevin the approval request.`;
}

async function createDirectiveForTurn(deps: LeonToolDeps, input: CreateDirectiveInput): Promise<string> {
  if (input.kind === 'direct') return createDirect(deps, input.text);
  return proposeStanding(deps, input.text);
}

function buildDirectiveTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const create = defineTool(
    deps,
    'create_directive',
    "Record Kevin's ask as a direct directive (only while handling his message), or propose a standing rule (inactive until Kevin replies /approve <id>).",
    CREATE_DIRECTIVE_SHAPE,
    async (input) => createDirectiveForTurn(deps, input),
  );

  const list = defineTool(
    deps,
    'list_directives',
    'List directives (active only by default).',
    LIST_DIRECTIVES_SHAPE,
    async (input) => JSON.stringify(listDirectives(deps.db, input.active_only).map(directiveForLeon)),
  );

  return [create, list];
}

function buildServiceStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'service_status',
    "Read a project's deployed service status from Keg.",
    SERVICE_STATUS_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      return fenceUntrusted('keg', JSON.stringify(await deps.keg.serviceStatus(project.kegService)));
    },
  );
}

function buildAskKevinTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'ask_kevin',
    'Ask Kevin a question on Telegram. Does not wait: his answer arrives later as a message in this conversation; hold that line of work until then.',
    ASK_KEVIN_SHAPE,
    async (input) => {
      await deps.notify({ kind: 'question', text: input.question });
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'ask', payload: { question: input.question } });
      return 'asked';
    },
  );
}

function buildNotifyKevinTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'notify_kevin',
    'Send Kevin a short notice on Telegram. Only for an exception (something broke or needs him) or a standing rule that acted. Repeats of the same ref within 24 h are dropped and at most 6 a day are sent; the rest wait for the next brief. Not for chat, progress or questions (use ask_kevin).',
    NOTIFY_KEVIN_SHAPE,
    async (input) => {
      const result = await deps.notify({ kind: input.category, ref: input.ref, text: input.text });
      return result === 'sent' ? 'sent' : `not sent now: ${result}`;
    },
  );
}

function readingJson(reading: WindowReading): Record<string, unknown> {
  return { ...reading, resetsAt: reading.resetsAt ?? null };
}

function decisionJson(decision: PacerDecision | undefined): Record<string, unknown> | null {
  if (decision === undefined) return null;
  if (decision.allow) return decision;
  return { ...decision, retryAt: decision.retryAt ?? null };
}

/** Explicit nulls, so Leon sees "no pause" rather than a missing field. Times are Unix seconds. */
function usageStatusJson(status: UsageStatus): string {
  return JSON.stringify({
    band: status.band,
    windows: status.windows.map(readingJson),
    pausedUntil: status.pausedUntil ?? null,
    pauseReason: status.pauseReason ?? null,
    lastDecision: decisionJson(status.lastDecision),
  });
}

function buildUsageStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'usage_status',
    'Claude subscription usage as the pacer sees it: time band, latest window readings (utilization 0-1, resetsAt in Unix seconds), any pause, and its last dispatch decision.',
    USAGE_STATUS_SHAPE,
    async () => usageStatusJson(deps.pacer.status()),
  );
}

/** Leon's whole tool set. Plan B adds usage_status (and later create_job/update_job/list_jobs). */
export function buildLeonTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  return [
    ...buildTicketTools(deps),
    ...buildRunTools(deps),
    ...buildDirectiveTools(deps),
    buildServiceStatusTool(deps),
    buildAskKevinTool(deps),
    buildNotifyKevinTool(deps),
    buildUsageStatusTool(deps),
  ];
}
