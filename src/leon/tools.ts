import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { createDirective, listDirectives } from '../directives.js';
import type { Directive } from '../directives.js';
import { appendEvent } from '../store/events.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool, LEON_ACTOR, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildRunTools } from './tools-runs.js';
import { buildTicketTools } from './tools-tickets.js';

export type { LeonToolDeps } from './tool-kit.js';

export const CREATE_DIRECTIVE_SHAPE = {
  kind: z.enum(['direct', 'standing']).describe('direct: a one-off ask from Kevin; standing: a durable rule'),
  text: z.string().min(1),
};

export const LIST_DIRECTIVES_SHAPE = {
  active_only: z.boolean().default(true),
};

export const SERVICE_STATUS_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
};

export const ASK_KEVIN_SHAPE = {
  question: z.string().min(1),
};

/** An inactive directive (unapproved proposal or revoked) is not Kevin's authority: its text is fenced. */
function directiveForLeon(directive: Directive): Directive {
  if (directive.active) return directive;
  return { ...directive, text: fenceUntrusted('directive', directive.text) };
}

function buildDirectiveTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const create = defineTool(
    deps,
    'create_directive',
    'Record a directive from Kevin (direct ask or standing rule). Returns the new directive.',
    CREATE_DIRECTIVE_SHAPE,
    async (input) => JSON.stringify(createDirective(deps.db, input.kind, input.text)),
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
      await deps.sendTelegram(deps.redactor.redact(input.question));
      appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'ask', payload: { question: input.question } });
      return 'asked';
    },
  );
}

/** Leon's whole tool set (Plan A). Plan B adds create_job/update_job/list_jobs and usage_status. */
export function buildLeonTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  return [
    ...buildTicketTools(deps),
    ...buildRunTools(deps),
    ...buildDirectiveTools(deps),
    buildServiceStatusTool(deps),
    buildAskKevinTool(deps),
  ];
}
