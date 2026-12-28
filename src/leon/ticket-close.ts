import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { withProofBlock } from '../coordinator/proof-block.js';
import type { ProofLines } from '../coordinator/proof-block.js';
import { appendEvent } from '../store/events.js';
import { offKevinListField, whenOnKevinsList, withdrawnBecause } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import type { Redactor } from '../store/redact.js';
import { isRecord } from '../errors.js';
import { KEVIN_ACTION, recordKevinHold, staysStoppedBlocker, STOP_ACTION, writeLifted } from '../kevin-hold.js';

export type ClosingStatus = 'done' | 'cancelled';
export type CloseActor = 'kevin' | 'leon';

export const SECURITY_CLOSE_REFUSAL = 'the ticket is labelled security: only Kevin closes it, in Workbench';
const SECURITY_LABELS: readonly string[] = ['security', 'security-core'];
const UNDOABLE_STATUSES: readonly string[] = ['blocked', 'ready', 'needs_spec'];
const INVISIBLE_CHARACTERS = /\p{Cf}/gu;

export interface CloseDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment' | 'kevinHold'>;
  now: () => Date;
}

export interface Closure {
  status: ClosingStatus;
  actor: CloseActor;
  reason: string;
  ending?: string;
  offKevinList?: OffKevinList | undefined;
  kevinSaid?: boolean;
}

export function securityCloseRefusal(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  const isSecurity = (ticket.labels ?? []).some((label) => SECURITY_LABELS.includes(label.normalize('NFKC').replace(INVISIBLE_CHARACTERS, '').trim().toLowerCase()));
  return isSecurity ? SECURITY_CLOSE_REFUSAL : undefined;
}

const CLOSE_TAKEN_BACK = 'Bullpen could not close the ticket, so it took back the wait it had only set for that close';
const NO_RUN = 'n/a: closed by Bullpen without a coordinator run or release';
const NO_CHECK_AT_CLOSE = 'n/a: Bullpen ran no check of its own when it closed this ticket';

function closeProof(missing: string): ProofLines {
  return {
    change: missing,
    slop: missing,
    tests: missing,
    'red/green': missing,
    ui: missing,
    live: missing,
    'not verified': 'the work itself; Bullpen closed the ticket for the reason above',
  };
}

function closingPatch(closure: Closure, day: string): Record<string, unknown> {
  const why = `Closed by Bullpen (${closure.actor === 'kevin' ? "Kevin's answer" : 'Leon'}, ${day}): ${closure.reason}`;
  if (closure.status === 'cancelled') return { status: closure.status, blocker: null, cancellation: { resolution: 'cancelled', reason: why } };
  const proof = closure.ending === undefined ? closeProof(NO_RUN) : closeProof(NO_CHECK_AT_CLOSE);
  return { status: closure.status, blocker: null, result: withProofBlock(`${why}. ${closure.ending ?? 'No coordinator run or release.'}`, proof), retroactive_reason: why };
}

async function commentOrLog(deps: CloseDeps, ticket: string, body: string): Promise<void> {
  try {
    await deps.workbench.comment(ticket, body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ticket, payload: { stage: 'ticket_close_comment', message } });
  }
}

export function undoRefusal(status: string): string | undefined {
  return UNDOABLE_STATUSES.includes(status) ? undefined : 'only a blocked, ready or needs_spec ticket can be closed, so that it can be undone';
}

async function doneThroughBlocked(deps: CloseDeps, ticket: WorkbenchTicket, patch: Record<string, unknown>): Promise<WorkbenchTicket> {
  const action = 'Bullpen is closing this ticket; if it stays blocked, close it in Workbench';
  const blocker = staysStoppedBlocker(action, deps.now(), KEVIN_ACTION, 'user_input');
  const held = await deps.workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker });
  try {
    return await deps.workbench.updateTicket(ticket.id, held.version, patch);
  } catch (error) {
    await deps.workbench.updateTicket(ticket.id, held.version, { status: 'needs_spec', blocker: null, ...offKevinListField(withdrawnBecause(deps.redactor, CLOSE_TAKEN_BACK)) });
    throw error;
  }
}

export async function closeWithRecord(deps: CloseDeps, state: TicketState, closure: Closure, line: string): Promise<void> {
  const { id, status: previousStatus } = state.ticket;
  const patch = closingPatch(closure, deps.now().toISOString().slice(0, 10));
  const write = (version: number): Promise<WorkbenchTicket> => closure.status === 'done' && previousStatus === 'needs_spec'
    ? doneThroughBlocked(deps, state.ticket, { ...patch, ...offKevinListField(closure.offKevinList) })
    : deps.workbench.updateTicket(id, version, { ...patch, ...whenOnKevinsList(state, closure.offKevinList) });
  const closed = closure.actor === 'kevin' || closure.kevinSaid === true ? await writeLifted(deps.workbench, state, write) : await write(state.ticket.version);
  appendEvent(deps.db, deps.redactor, {
    actor: closure.actor,
    kind: 'ticket_closed',
    ticket: id,
    payload: { status: closure.status, reason: closure.reason, previousStatus, previousBlocker: state.rawBlocker ?? null, previousResult: state.result ?? null, closedVersion: closed.version },
  });
  await commentOrLog(deps, id, `${line} Bullpen closed the ticket as ${closure.status}${closure.actor === 'kevin' ? " on Kevin's answer" : ''}. To undo, tell Bullpen "reopen ${id}".`);
}

interface ClosedRecord {
  previousStatus: string;
  previousBlocker: Record<string, unknown> | null;
  previousResult: string | null;
  closedVersion: number;
}

function lastClosed(db: DatabaseSync, ticket: string): ClosedRecord | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'ticket_closed' AND ticket = ? ORDER BY id DESC LIMIT 1").get(ticket);
  return row === undefined ? undefined : JSON.parse(String(row['payload'])) as ClosedRecord;
}

function userOwned(blocker: Record<string, unknown> | null): { reason: string; action: string } | undefined {
  const resolution = blocker?.['resolution'];
  if (!isRecord(resolution) || (resolution['owner'] !== 'user' && resolution['owner'] !== 'shared')) return undefined;
  return { reason: String(blocker?.['reason'] ?? ''), action: String(resolution['action'] ?? STOP_ACTION) };
}

async function reopenAsHold(deps: CloseDeps, state: TicketState, record: ClosedRecord, stop: { reason: string; action: string }): Promise<string> {
  const { id, version } = state.ticket;
  const parked = isHalfReopened(deps.db, id) && state.ticket.status === 'needs_spec';
  if (!parked && version !== record.closedVersion) return `refused: ${id} changed since Bullpen closed it`;
  const result = record.previousResult === null ? {} : { result: record.previousResult };
  const parkedVersion = parked ? version : await parkInNeedsSpec(deps, id, version, result);
  const write = (blocker: Record<string, unknown>): Promise<unknown> => deps.workbench.updateTicket(id, parkedVersion, { status: 'blocked', blocker });
  await recordKevinHold({ kevinHold: deps.workbench.kevinHold, write, ticketId: id, ...stop });
  appendEvent(deps.db, deps.redactor, { actor: 'leon', kind: 'ticket_reopened', ticket: id, payload: { status: 'blocked' } });
  await commentOrLog(deps, id, 'Bullpen undid its close and reopened the ticket as blocked.');
  return `${id} reopened as blocked`;
}

function reopeningPatch(record: ClosedRecord): Record<string, unknown> {
  const blocker = userOwned(record.previousBlocker) === undefined ? record.previousBlocker : null;
  return {
    status: record.previousStatus,
    ...(blocker === null ? {} : { blocker }),
    ...(record.previousResult === null ? {} : { result: record.previousResult }),
  };
}

export function isHalfReopened(db: DatabaseSync, ticket: string): boolean {
  const row = db.prepare(`SELECT kind FROM events WHERE ticket = ? AND (kind IN ('ticket_closed', 'ticket_reopen_started', 'ticket_reopened')
    OR (kind = 'ticket_decision' AND actor = 'kevin' AND json_extract(payload, '$.result') = 'ready')) ORDER BY id DESC LIMIT 1`).get(ticket);
  return row?.['kind'] === 'ticket_reopen_started';
}

function isParked(state: TicketState, record: ClosedRecord): boolean {
  const { ticket, blocker } = state;
  return ticket.status === 'needs_spec' && blocker !== undefined
    && blocker.cause === record.previousBlocker?.['cause'] && blocker.reason === record.previousBlocker['reason'];
}

async function parkInNeedsSpec(deps: CloseDeps, ticket: string, version: number, patch: Record<string, unknown>): Promise<number> {
  appendEvent(deps.db, deps.redactor, { actor: 'leon', kind: 'ticket_reopen_started', ticket, payload: {} });
  const parked = await deps.workbench.updateTicket(ticket, version, { ...patch, status: 'needs_spec' });
  return parked.version;
}

export async function reopenClosed(deps: CloseDeps, ticketId: string): Promise<string> {
  const id = ticketId.toUpperCase();
  const record = lastClosed(deps.db, id);
  if (record === undefined) return `refused: Bullpen did not close ${id}; reopen it in Workbench`;
  const viaNeedsSpec = record.previousStatus === 'blocked';
  try {
    const state = await deps.workbench.getTicketState(id);
    const stop = userOwned(record.previousBlocker);
    if (stop !== undefined && record.previousStatus === 'blocked') return await reopenAsHold(deps, state, record, stop);
    const parked = isHalfReopened(deps.db, id) && isParked(state, record);
    if (!parked && state.ticket.version !== record.closedVersion) return `refused: ${id} changed since Bullpen closed it`;
    const patch = reopeningPatch(record);
    const version = viaNeedsSpec && !parked ? await parkInNeedsSpec(deps, id, state.ticket.version, patch) : state.ticket.version;
    await deps.workbench.updateTicket(id, version, patch);
    appendEvent(deps.db, deps.redactor, { actor: 'leon', kind: 'ticket_reopened', ticket: id, payload: { status: patch['status'] } });
    await commentOrLog(deps, id, `Bullpen undid its close and reopened the ticket as ${String(patch['status'])}.`);
    return `${id} reopened as ${String(patch['status'])}`;
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    if (viaNeedsSpec && isHalfReopened(deps.db, id)) return `${id} was not fully reopened (Workbench ${error.status}): it may be in needs_spec. Ask to reopen it again to finish.`;
    return `${id} was not reopened (Workbench ${error.status})`;
  }
}
