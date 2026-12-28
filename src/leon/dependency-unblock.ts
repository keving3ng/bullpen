import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { isForegroundHandoff } from '../reroute/label.js';
import { isHumanOnlyTicket, protectedUnblockRefusal } from '../dispatch-authority.js';
import { appendEvent } from '../store/events.js';
import { whenOnKevinsList, withdrawnBecause } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import type { Redactor } from '../store/redact.js';
import { unblockRefusal } from './ticket-decisions.js';
import type { TicketBlocker } from '../clients/workbench.js';
import { CONFIG_CHANGE_ACTION, configChangeResumeFields, EXTERNAL_SYSTEM_CAUSE } from '../coordinator/config-change.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { KEVIN_ACTION, recordKevinHold } from '../kevin-hold.js';

const ACTOR = 'bullpen';
const DONE_STATUS = 'done';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
const NEEDS_SPEC_STATUS = 'needs_spec';
const TRIAGE_RESULT = 'triage';
const DEPENDENCY_CAUSE = 'dependency';
const CANCELLED_STATUS = 'cancelled';
const KEVIN_STEP_FIELDS: readonly string[] = ['user_action', 'options', 'kind', 'recommendation'];
const FINISHED_STATUSES: readonly string[] = [DONE_STATUS, CANCELLED_STATUS];

function isConfigChangeWait(blocker: Pick<TicketBlocker, 'cause' | 'resolutionAction'> | undefined): boolean {
  return blocker?.cause === EXTERNAL_SYSTEM_CAUSE && blocker.resolutionAction === CONFIG_CHANGE_ACTION;
}

function isSweptBlocker(blocker: Pick<TicketBlocker, 'cause' | 'resolutionAction'> | undefined): boolean {
  if (blocker?.resolutionAction === AWAITING_RELEASE_ACTION) return false;
  return blocker?.cause === DEPENDENCY_CAUSE || isConfigChangeWait(blocker);
}


export type DependencyWorkbench = Pick<WorkbenchClient, 'listTasks' | 'getTicketState' | 'getTicket' | 'updateTicket' | 'comment' | 'kevinHold'>;

export interface DependencyUnblockDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: DependencyWorkbench;
}

function logError(deps: DependencyUnblockDeps, ticket: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', ticket, payload: { stage: 'dependency_unblock', ticket, message } });
}

function mayNameStepForKevin(state: TicketState): boolean {
  const resolution = state.rawBlocker?.['resolution'];
  if (typeof resolution !== 'object' || resolution === null) return true;
  return Object.entries(resolution).some(([name, value]) => {
    const isEmpty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
    return KEVIN_STEP_FIELDS.includes(name) && !isEmpty;
  });
}

function finishedWaitField(deps: DependencyUnblockDeps, state: TicketState, why: string): { off_kevin_list?: OffKevinList } {
  return mayNameStepForKevin(state) ? {} : whenOnKevinsList(state, withdrawnBecause(deps.redactor, why));
}

async function unblockOne(deps: DependencyUnblockDeps, candidate: WorkbenchTicket, statusOf: (id: string) => Promise<string>): Promise<string | undefined> {
  const state = await deps.workbench.getTicketState(candidate.id);
  const dependency = state.blocker?.resolutionTaskId;
  if (dependency === undefined || !isSweptBlocker(state.blocker)) return undefined;
  const configChange = isConfigChangeWait(state.blocker);
  if (unblockRefusal(state, deps.projects) !== undefined) return undefined;
  if (protectedUnblockRefusal(state.ticket, deps.projects) !== undefined) return undefined;
  if (!(state.ticket.dependsOn ?? []).includes(dependency)) return undefined;
  if (configChange && (await statusOf(dependency)) === CANCELLED_STATUS) return handBackCancelled(deps, state.ticket, dependency);
  if ((await statusOf(dependency)) === CANCELLED_STATUS) return handBackToTriage(deps, state, dependency);
  if ((await statusOf(dependency)) !== DONE_STATUS) return undefined;
  for (const id of new Set([...(state.ticket.dependsOn ?? []), ...(state.ticket.blockedBy ?? [])])) {
    if (!FINISHED_STATUSES.includes(await statusOf(id))) return undefined;
  }
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, { status: READY_STATUS, blocker: null, ...finishedWaitField(deps, state, `The ticket it waited on, ${dependency}, finished.`) });
  try {
    const rerun = configChange ? ' The next run reruns only the failed deploy, once.' : '';
    await deps.workbench.comment(state.ticket.id, `Bullpen: dependency ${dependency} is done, so the blocker was cleared and the ticket moved to Ready.${rerun}`);
  } catch (error) {
    logError(deps, state.ticket.id, error);
  }
  appendEvent(deps.db, deps.redactor, {
    actor: ACTOR, kind: 'ticket_decision', ticket: state.ticket.id,
    payload: { ticket: state.ticket.id, ...(configChange ? configChangeResumeFields(dependency) : { source: 'dependency', dependency, result: 'ready' }) },
  });
  return `${state.ticket.id} (${dependency} done)`;
}

async function handBackCancelled(deps: DependencyUnblockDeps, ticket: WorkbenchTicket, request: string): Promise<undefined> {
  const reason = `Keg's change request ${request} was cancelled, so this ticket's deploy cannot pass by itself.`;
  const write = (blocker: Record<string, unknown>): Promise<unknown> => deps.workbench.updateTicket(ticket.id, ticket.version, { status: BLOCKED_STATUS, blocker });
  await recordKevinHold({ kevinHold: deps.workbench.kevinHold, write, ticketId: ticket.id, reason, action: KEVIN_ACTION });
  appendEvent(deps.db, deps.redactor, {
    actor: ACTOR, kind: 'ticket_decision', ticket: ticket.id,
    payload: { ticket: ticket.id, source: 'config_change', dependency: request, result: 'cancelled' },
  });
  return undefined;
}

function wasHandedBack(db: DatabaseSync, ticketId: string, dependency: string): boolean {
  return db.prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = 'dependency' AND json_extract(payload, '$.dependency') = ?
    AND json_extract(payload, '$.result') = ? LIMIT 1`).get(ticketId, dependency, TRIAGE_RESULT) !== undefined;
}

async function handBackToTriage(deps: DependencyUnblockDeps, state: TicketState, dependency: string): Promise<undefined> {
  const { ticket } = state;
  if (wasHandedBack(deps.db, ticket.id, dependency)) return undefined;
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: NEEDS_SPEC_STATUS, blocker: null, ...finishedWaitField(deps, state, `The ticket it waited on, ${dependency}, was cancelled.`) });
  try {
    await deps.workbench.comment(ticket.id, `Bullpen: the blocker task ${dependency} was cancelled, so this ticket went back to triage. Triage: decide whether it can go ahead without ${dependency}, needs changing, or is no longer wanted; ask Kevin only if you cannot tell.`, { type: 'note', to: 'Triage' });
  } catch (error) {
    logError(deps, ticket.id, error);
  }
  appendEvent(deps.db, deps.redactor, {
    actor: ACTOR, kind: 'ticket_decision', ticket: ticket.id,
    payload: { ticket: ticket.id, source: 'dependency', dependency, result: TRIAGE_RESULT },
  });
  return undefined;
}

function mayWaitOnDependency(task: WorkbenchTaskDetail): boolean {
  if (task.listedBlocker === undefined) return true;
  return task.listedBlocker !== null && isSweptBlocker(task.listedBlocker) && task.listedBlocker.resolutionTaskId !== undefined;
}

async function unblockProject(deps: DependencyUnblockDeps, workbenchProject: string, statusOf: (id: string) => Promise<string>): Promise<string[]> {
  let tasks: WorkbenchTaskDetail[];
  try {
    tasks = await deps.workbench.listTasks(workbenchProject, 'active');
  } catch (error) {
    logError(deps, workbenchProject, error);
    return [];
  }
  const unblocked: string[] = [];
  for (const task of tasks.filter((candidate) => candidate.status === BLOCKED_STATUS && !isHumanOnlyTicket(candidate) && !isForegroundHandoff(candidate) && mayWaitOnDependency(candidate))) {
    const done = await unblockSafely(deps, task, statusOf);
    if (done !== undefined) unblocked.push(done);
  }
  return unblocked;
}

async function unblockSafely(deps: DependencyUnblockDeps, task: WorkbenchTaskDetail, statusOf: (id: string) => Promise<string>): Promise<string | undefined> {
  try {
    return await unblockOne(deps, task, statusOf);
  } catch (error) {
    logError(deps, task.id, error);
    return undefined;
  }
}

export async function unblockDoneDependencies(deps: DependencyUnblockDeps, only?: readonly string[]): Promise<string[]> {
  const statuses = new Map<string, Promise<string>>();
  const statusOf = (id: string): Promise<string> => {
    let status = statuses.get(id);
    if (status === undefined) {
      status = deps.workbench.getTicket(id).then((ticket) => ticket.status);
      statuses.set(id, status);
      status.catch(() => statuses.delete(id));
    }
    return status;
  };
  const unblocked: string[] = [];
  for (const project of deps.projects.filter((candidate) => only === undefined || only.includes(candidate.name))) {
    unblocked.push(...(await unblockProject(deps, project.workbenchProject, statusOf)));
  }
  return unblocked;
}

export const FULL_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

export function createDependencySweeper(deps: DependencyUnblockDeps, now: () => Date): (only?: readonly string[]) => Promise<string[]> {
  let lastFull: number | undefined;
  return async (only) => {
    if (only !== undefined) return unblockDoneDependencies(deps, only);
    const at = now().getTime();
    if (lastFull !== undefined && at - lastFull < FULL_SWEEP_INTERVAL_MS) return [];
    const unblocked = await unblockDoneDependencies(deps);
    lastFull = at;
    return unblocked;
  };
}
