import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { isHumanOnlyTicket, protectedUnblockRefusal } from '../dispatch-authority.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { unblockRefusal } from './ticket-decisions.js';
import type { TicketBlocker } from '../clients/workbench.js';
import { CONFIG_CHANGE_ACTION, configChangeResumeFields, EXTERNAL_SYSTEM_CAUSE } from '../coordinator/config-change.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';

/**
 * BULLPEN-66:
 *   Scope: "When a ticket's blocker is a dependency (resolution.task_id) and that ticket becomes done, Leon sets the
 *   dependent ticket to Ready automatically. Example: BULLPEN-63 and BULLPEN-39 wait on BULLPEN-62."
 *   Acceptance: "A dependency-blocked ticket goes Ready when its dependency is done." Kevin's decision (2026-12-06):
 *   "Yes, auto-clear", for dependency blockers owned by a user (Kevin) as well as by an agent (directive #12).
 *
 * A ticket blocked on a dependency (Workbench blocker cause `dependency` with `blocker.resolution.task_id`, a task the
 * ticket declares in `depends_on`) goes to Ready once every declared dependency is done. Run on every heartbeat,
 * including the project heartbeat after each run end (heartbeatAfterRunEnd), so a dependent ticket moves as soon as
 * its dependency finishes. Guards: the blocker's cause is `dependency`; managed projects only; never human-step/human-only;
 * the blocker is owned by the agent or the user (unblockRefusal); and never a ticket of a protected project whose tickets
 * Leon cannot edit (protectedUnblockRefusal: Workbench, kegclaude). Bullpen's own tickets are the exception the ticket
 * names (BULLPEN-63 and BULLPEN-39 wait on BULLPEN-62): only status and blocker change, never the spec.
 *
 * Workbench traffic: a project-scoped sweep (after a run end, when a dependency may just have finished) always runs; a
 * full sweep runs at most once per FULL_SWEEP_INTERVAL_MS (createDependencySweeper).
 *
 * Who can write the fields it trusts: Kevin and Bullpen's main process. Coordinators never hold a Workbench token
 * (BENCH-85: the token is main-process only and reaches no coordinator env); their blockers are written by finalize
 * with cause user_input, verification or (BULLPEN-163, awaiting the next self-deploy) dependency, and never a task_id, so a
 * coordinator cannot craft a dependency blocker this sweep clears. The one exception (BULLPEN-216): a coordinator names
 * Keg's change request its failed deploy waits on; finalize links it only while Workbench reads it open, so the most a
 * false report does is hold its own ticket until that ticket is done and then rerun one deploy. A ticket
 * freed here goes through every dispatch brake as any Ready ticket does, and Bullpen's own tickets start only once Kevin approved them in keg-stamper (BULLPEN-74).
 */

const ACTOR = 'bullpen';
const DONE_STATUS = 'done';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
/** BULLPEN-PICK-2b: triage (Tess) picks up every unclaimed needs_spec ticket (src/triage/select.ts). */
const NEEDS_SPEC_STATUS = 'needs_spec';
const TRIAGE_RESULT = 'triage';
/** Only a blocker of this cause is cleared by the sweep: a user_input or other blocker that merely names a task waits for Kevin. */
const DEPENDENCY_CAUSE = 'dependency';
const CANCELLED_STATUS = 'cancelled';
/** Workbench's terminal statuses: a declared dependency in one no longer holds its dependent. */
const FINISHED_STATUSES: readonly string[] = [DONE_STATUS, CANCELLED_STATUS];

/**
 * BULLPEN-216: a deploy waiting on Keg's change request (cause external_system with Bullpen's own action, written by
 * finalize from a verified request) is swept like a dependency. Only Bullpen's main process writes that action.
 */
function isConfigChangeWait(blocker: Pick<TicketBlocker, 'cause' | 'resolutionAction'> | undefined): boolean {
  return blocker?.cause === EXTERNAL_SYSTEM_CAUSE && blocker.resolutionAction === CONFIG_CHANGE_ACTION;
}

/** BULLPEN-258: a release wait is closed by the release job and never requeued here, even when it names a task. */
function isSweptBlocker(blocker: Pick<TicketBlocker, 'cause' | 'resolutionAction'> | undefined): boolean {
  if (blocker?.resolutionAction === AWAITING_RELEASE_ACTION) return false;
  return blocker?.cause === DEPENDENCY_CAUSE || isConfigChangeWait(blocker);
}


export type DependencyWorkbench = Pick<WorkbenchClient, 'listTasks' | 'getTicketState' | 'getTicket' | 'updateTicket' | 'comment'>;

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

/** Moves one blocked ticket to Ready if its dependency is done; returns `<id> (<dependency> done)` when it did. */
async function unblockOne(deps: DependencyUnblockDeps, candidate: WorkbenchTicket, statusOf: (id: string) => Promise<string>): Promise<string | undefined> {
  const state = await deps.workbench.getTicketState(candidate.id);
  const dependency = state.blocker?.resolutionTaskId;
  if (dependency === undefined || !isSweptBlocker(state.blocker)) return undefined;
  const configChange = isConfigChangeWait(state.blocker);
  // Managed project, not human-step/human-only, still blocked, blocker owned by the agent or the user (Kevin's "Yes, auto-clear").
  if (unblockRefusal(state, deps.projects) !== undefined) return undefined;
  if (protectedUnblockRefusal(state.ticket, deps.projects) !== undefined) return undefined;
  // The blocker's task must be a declared dependency (Workbench depends_on), not just a task named in blocker text.
  if (!(state.ticket.dependsOn ?? []).includes(dependency)) return undefined;
  // BULLPEN-216: a cancelled change request will never let the deploy pass: Kevin decides, and the sweep stops looking.
  if (configChange && (await statusOf(dependency)) === CANCELLED_STATUS) return handBackCancelled(deps, state.ticket, dependency);
  // BULLPEN-PICK-2b: the ticket's own blocker task was cancelled: triage decides what happens to the ticket, once.
  if ((await statusOf(dependency)) === CANCELLED_STATUS) return handBackToTriage(deps, state.ticket, dependency);
  // The blocker's task must be done.
  if ((await statusOf(dependency)) !== DONE_STATUS) return undefined;
  // Every other declared depends_on and anything still in blocked_by must be finished. BULLPEN-PICK-2: cancelled counts as
  // finished, as Workbench counts it (blocked_by and the claim check), or the ticket waited forever on a dropped task.
  for (const id of new Set([...(state.ticket.dependsOn ?? []), ...(state.ticket.blockedBy ?? [])])) {
    if (!FINISHED_STATUSES.includes(await statusOf(id))) return undefined;
  }
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, { status: READY_STATUS, blocker: null });
  // The ticket is Ready now: a failed comment must not leave the move unrecorded.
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

/** BULLPEN-216: the change request was cancelled: the ticket stays blocked, now for Kevin, and is not swept again. */
async function handBackCancelled(deps: DependencyUnblockDeps, ticket: WorkbenchTicket, request: string): Promise<undefined> {
  const reason = `Keg's change request ${request} was cancelled, so this ticket's deploy cannot pass by itself.`;
  const resolution = { owner: 'user', action: 'File the configuration change with Keg again or decide what to do, then move the ticket back to Ready', task_id: request };
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: BLOCKED_STATUS, blocker: { cause: 'user_input', reason, resolution } });
  appendEvent(deps.db, deps.redactor, {
    actor: ACTOR, kind: 'ticket_decision', ticket: ticket.id,
    payload: { ticket: ticket.id, source: 'config_change', dependency: request, result: 'cancelled' },
  });
  return undefined;
}

/** True when this ticket was already handed back to triage for this cancelled blocker task. */
function wasHandedBack(db: DatabaseSync, ticketId: string, dependency: string): boolean {
  return db.prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = 'dependency' AND json_extract(payload, '$.dependency') = ?
    AND json_extract(payload, '$.result') = ? LIMIT 1`).get(ticketId, dependency, TRIAGE_RESULT) !== undefined;
}

/**
 * BULLPEN-PICK-2b: the blocker task was cancelled, so the ticket goes back to needs_spec, where triage decides whether it
 * can go ahead, needs changing or is no longer wanted, and asks Kevin only if it cannot tell. Once per cancelled task:
 * if the ticket comes back blocked on the same task, the sweep leaves it alone.
 */
async function handBackToTriage(deps: DependencyUnblockDeps, ticket: WorkbenchTicket, dependency: string): Promise<undefined> {
  if (wasHandedBack(deps.db, ticket.id, dependency)) return undefined;
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: NEEDS_SPEC_STATUS, blocker: null });
  // The ticket is in needs_spec now: a failed comment must not leave the hand-back unrecorded.
  try {
    await deps.workbench.comment(ticket.id, `Bullpen: the blocker task ${dependency} was cancelled, so this ticket went back to triage. Triage: decide whether it can go ahead without ${dependency}, needs changing, or is no longer wanted; ask Kevin only if you cannot tell.`);
  } catch (error) {
    logError(deps, ticket.id, error);
  }
  appendEvent(deps.db, deps.redactor, {
    actor: ACTOR, kind: 'ticket_decision', ticket: ticket.id,
    payload: { ticket: ticket.id, source: 'dependency', dependency, result: TRIAGE_RESULT },
  });
  return undefined;
}

/** False when the listing already shows the task is not blocked on a dependency, so no per-ticket read is needed. */
function mayWaitOnDependency(task: WorkbenchTaskDetail): boolean {
  if (task.listedBlocker === undefined) return true;
  return task.listedBlocker !== null && isSweptBlocker(task.listedBlocker) && task.listedBlocker.resolutionTaskId !== undefined;
}

/** The blocked tickets of one Workbench project moved to Ready; a failed listing or ticket is logged and skipped. */
async function unblockProject(deps: DependencyUnblockDeps, workbenchProject: string, statusOf: (id: string) => Promise<string>): Promise<string[]> {
  let tasks: WorkbenchTaskDetail[];
  try {
    tasks = await deps.workbench.listTasks(workbenchProject, 'active');
  } catch (error) {
    logError(deps, workbenchProject, error);
    return [];
  }
  const unblocked: string[] = [];
  for (const task of tasks.filter((candidate) => candidate.status === BLOCKED_STATUS && !isHumanOnlyTicket(candidate) && mayWaitOnDependency(candidate))) {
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

/** One sweep over every managed project's blocked tickets. A failure on one ticket is logged and the sweep goes on. */
export async function unblockDoneDependencies(deps: DependencyUnblockDeps, only?: readonly string[]): Promise<string[]> {
  const statuses = new Map<string, Promise<string>>();
  const statusOf = (id: string): Promise<string> => {
    let status = statuses.get(id);
    if (status === undefined) {
      status = deps.workbench.getTicket(id).then((ticket) => ticket.status);
      statuses.set(id, status);
      // A failed read is not cached: the next ticket waiting on the same dependency tries again.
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

/** A full sweep (every managed project) runs at most this often; project-scoped sweeps after a run end always run. */
export const FULL_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

/** The heartbeat's sweep: full sweeps are rate-bounded, project-scoped ones are not. A failed full sweep may retry next beat. */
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
