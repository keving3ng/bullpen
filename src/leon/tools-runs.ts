import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { getTicketDirective } from '../directives.js';
import { defineTool, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** Spec §5.3: directive #0 is "Work the Ready queue", so a Ready ticket is covered by it. */
const READY_QUEUE_DIRECTIVE_ID = 0;
const READY_STATUS = 'ready';

export const DISPATCH_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
  ticket: z.string().min(1).describe('Workbench ticket id'),
  directive_id: z.number().int().min(0).optional()
    .describe("Defaults to the ticket's linked directive, else #0 when the ticket is Ready"),
};

export const MESSAGE_COORDINATOR_SHAPE = {
  run_id: z.string().min(1),
  text: z.string().min(1),
};

export const STOP_COORDINATOR_SHAPE = {
  run_id: z.string().min(1),
  reason: z.string().min(1),
};

export const LIST_RUNS_SHAPE = {};

/** Explicit directive, else the ticket's link, else #0 for a Ready ticket, else none (the dispatcher refuses). */
async function resolveDirective(deps: LeonToolDeps, ticket: string, explicit: number | undefined): Promise<number | undefined> {
  if (explicit !== undefined) return explicit;
  const linked = getTicketDirective(deps.db, ticket);
  if (linked !== undefined) return linked;
  const current = await deps.workbench.getTicket(ticket);
  return current.status === READY_STATUS ? READY_QUEUE_DIRECTIVE_ID : undefined;
}

export function buildRunTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const dispatch = defineTool(
    deps,
    'dispatch',
    'Start a coordinator on a ticket. The work must trace to a directive; the dispatcher refuses otherwise.',
    DISPATCH_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const directiveId = await resolveDirective(deps, input.ticket, input.directive_id);
      const result = await deps.supervisor.dispatch({ project: project.name, ticket: input.ticket, directiveId });
      if (!result.ok) return `refused: ${result.reason}`;
      return `dispatched: run ${result.runId ?? '(unknown)'} on ${input.ticket} under directive ${result.directiveId}`;
    },
  );

  const messageCoordinator = defineTool(
    deps,
    'message_coordinator',
    'Send a note to a running coordinator (delivered with its next attempt).',
    MESSAGE_COORDINATOR_SHAPE,
    async (input) => {
      await deps.supervisor.message(input.run_id, input.text);
      return `sent to run ${input.run_id}`;
    },
  );

  const stopCoordinator = defineTool(
    deps,
    'stop_coordinator',
    'Stop a running coordinator; the ticket is released with the reason.',
    STOP_COORDINATOR_SHAPE,
    async (input) => {
      await deps.supervisor.stop(input.run_id, input.reason);
      return `stopped run ${input.run_id}`;
    },
  );

  const listRuns = defineTool(
    deps,
    'list_runs',
    'List running coordinators (runId, project, ticket, directiveId, status, startedAt).',
    LIST_RUNS_SHAPE,
    async () => JSON.stringify(deps.supervisor.activeRuns()),
  );

  return [dispatch, messageCoordinator, stopCoordinator, listRuns];
}
