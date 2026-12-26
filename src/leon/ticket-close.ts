import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export type ClosingStatus = 'done' | 'cancelled';
export type CloseActor = 'kevin' | 'leon';

export const SECURITY_CLOSE_REFUSAL = 'the ticket is labelled security: only Kevin closes it, in Workbench';
const SECURITY_LABELS: readonly string[] = ['security', 'security-core'];
const BLOCKED_STATUS = 'blocked';
const NEEDS_SPEC_STATUS = 'needs_spec';
const READY_STATUS = 'ready';

export interface CloseDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;
  now: () => Date;
}

export interface Closure {
  status: ClosingStatus;
  actor: CloseActor;
  reason: string;
}

export function securityCloseRefusal(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  const isSecurity = (ticket.labels ?? []).some((label) => SECURITY_LABELS.includes(label.trim().toLowerCase()));
  return isSecurity ? SECURITY_CLOSE_REFUSAL : undefined;
}

function closingPatch(closure: Closure, day: string): Record<string, unknown> {
  const why = `Closed by Bullpen (${closure.actor === 'kevin' ? "Kevin's answer" : 'Leon'}, ${day}): ${closure.reason}`;
  if (closure.status === 'cancelled') return { status: closure.status, blocker: null, cancellation: { resolution: 'cancelled', reason: why } };
  return { status: closure.status, blocker: null, result: `${why}. No coordinator run or release.`, retroactive_reason: why };
}

async function commentOrLog(deps: CloseDeps, ticket: string, body: string): Promise<void> {
  try {
    await deps.workbench.comment(ticket, body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ticket, payload: { stage: 'ticket_close_comment', message } });
  }
}

export async function closeWithRecord(deps: CloseDeps, state: TicketState, closure: Closure, line: string): Promise<void> {
  const { id, version, status: previousStatus } = state.ticket;
  await deps.workbench.updateTicket(id, version, closingPatch(closure, deps.now().toISOString().slice(0, 10)));
  appendEvent(deps.db, deps.redactor, {
    actor: closure.actor,
    kind: 'ticket_closed',
    ticket: id,
    payload: { status: closure.status, reason: closure.reason, previousStatus, previousBlocker: state.blocker ?? null },
  });
  await commentOrLog(deps, id, `${line} Bullpen closed the ticket as ${closure.status}${closure.actor === 'kevin' ? " on Kevin's answer" : ''}. To undo, tell Bullpen "reopen ${id}".`);
}

interface ClosedRecord {
  status: string;
  previousStatus: string;
  previousBlocker: TicketState['blocker'] | null;
}

function lastClosed(db: DatabaseSync, ticket: string): ClosedRecord | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'ticket_closed' AND ticket = ? ORDER BY id DESC LIMIT 1").get(ticket);
  return row === undefined ? undefined : JSON.parse(String(row['payload'])) as ClosedRecord;
}

function reopeningPatch(record: ClosedRecord): Record<string, unknown> {
  const blocker = record.previousBlocker;
  if (record.previousStatus !== BLOCKED_STATUS || !blocker) {
    return { status: record.previousStatus === NEEDS_SPEC_STATUS ? NEEDS_SPEC_STATUS : READY_STATUS };
  }
  const resolution = {
    owner: blocker.resolutionOwner ?? 'user',
    action: blocker.resolutionAction ?? 'Reopened after an undo',
    ...(blocker.resolutionTaskId === undefined ? {} : { task_id: blocker.resolutionTaskId }),
  };
  return { status: BLOCKED_STATUS, blocker: { cause: blocker.cause, reason: blocker.reason, resolution } };
}

export async function reopenClosed(deps: CloseDeps, ticketId: string): Promise<string> {
  const id = ticketId.toUpperCase();
  const record = lastClosed(deps.db, id);
  if (record === undefined) return `refused: Bullpen did not close ${id}; reopen it in Workbench`;
  try {
    const state = await deps.workbench.getTicketState(id);
    if (state.ticket.status !== record.status) return `refused: ${id} changed since Bullpen closed it`;
    const patch = reopeningPatch(record);
    await deps.workbench.updateTicket(id, state.ticket.version, patch);
    appendEvent(deps.db, deps.redactor, { actor: 'leon', kind: 'ticket_reopened', ticket: id, payload: { status: patch['status'] } });
    await commentOrLog(deps, id, `Bullpen undid its close and reopened the ticket as ${String(patch['status'])}.`);
    return `${id} reopened as ${String(patch['status'])}`;
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return `${id} was not reopened (Workbench ${error.status})`;
  }
}
