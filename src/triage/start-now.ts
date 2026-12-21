import type { WorkbenchClient } from '../clients/workbench.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import { checkStartNow } from '../scheduler/auto-dispatch.js';
import type { StartNowCheckDeps } from '../scheduler/auto-dispatch.js';

/**
 * BULLPEN-198: "Start now" on Tess's question about a ticket from outside starts it at once, in code: no Leon turn,
 * so nothing the ticket says can steer anything else. It is Kevin's own start under directive #0, after
 * checkStartNow; a refusal leaves it queued for the heartbeat.
 */
export interface StartNowDeps extends StartNowCheckDeps {
  workbench: Pick<WorkbenchClient, 'getTicket'>;
  supervisor: Pick<Supervisor, 'dispatch'>;
}

const QUEUED = 'It stays in the queue for the heartbeat.';

/** Kevin's one-line reply. */
export async function startApprovedTicket(deps: StartNowDeps, ticketId: string): Promise<string> {
  const ticket = await deps.workbench.getTicket(ticketId);
  const check = await checkStartNow(deps, ticket);
  if (!check.ok) return `${ticket.id} was not started: ${check.reason}. ${QUEUED}`;
  const result = await deps.supervisor.dispatch({ project: check.project, ticket: ticket.id, directiveId: check.directiveId, priority: ticket.priority, autonomous: false });
  if (!result.ok) return `${ticket.id} was not started now: ${result.reason}. ${QUEUED}`;
  return `${ticket.id} started (run ${result.runId ?? 'unknown'}).`;
}
