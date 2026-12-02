import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { getTicketDirective } from '../directives.js';
import { listRecentRuns } from '../store/runs.js';
import { defineTool, requireManagedTicket, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** Spec §5.3: directive #0 is "Work the Ready queue", so a Ready ticket is covered by it. */
const READY_QUEUE_DIRECTIVE_ID = 0;
const READY_STATUS = 'ready';
const DEFAULT_RECENT_RUNS = 10;
const MAX_RECENT_RUNS = 50;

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

export const RECENT_RUNS_SHAPE = {
  project: z.string().min(1).optional().describe('Bullpen project name; all projects when omitted'),
  limit: z.number().int().min(1).max(MAX_RECENT_RUNS).default(DEFAULT_RECENT_RUNS),
};

/** Explicit directive, else the ticket's link, else #0 for a Ready ticket, else none (the dispatcher refuses). */
function resolveDirective(deps: LeonToolDeps, ticket: WorkbenchTicket, explicit: number | undefined): number | undefined {
  if (explicit !== undefined) return explicit;
  const linked = getTicketDirective(deps.db, ticket.id);
  if (linked !== undefined) return linked;
  return ticket.status === READY_STATUS ? READY_QUEUE_DIRECTIVE_ID : undefined;
}

export function buildRunTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const dispatch = defineTool(
    deps,
    'dispatch',
    'Start a coordinator on a ticket. The work must trace to a directive; the dispatcher refuses otherwise.',
    DISPATCH_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const ticket = await requireManagedTicket(deps, input.ticket);
      const directiveId = resolveDirective(deps, ticket, input.directive_id);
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
    'Stop a running coordinator; the ticket moves to backlog (released with the reason if that fails).',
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

  const recentRuns = defineTool(
    deps,
    'recent_runs',
    'List ended coordinator runs, newest first (runId, project, ticket, directive, status, outcome, startedAt, endedAt, and the blocked/error reason when there is one).',
    RECENT_RUNS_SHAPE,
    async (input) => {
      const project = input.project === undefined ? undefined : resolveProject(deps.projects, input.project).name;
      const query = project === undefined ? { limit: input.limit } : { project, limit: input.limit };
      return JSON.stringify(listRecentRuns(deps.db, query));
    },
  );

  return [dispatch, messageCoordinator, stopCoordinator, listRuns, recentRuns];
}
