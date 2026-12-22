/**
 * BULLPEN-199: Kevin's decision that an unprotected docs project's runs may change code, kept in Bullpen's database.
 *
 * The project list lives in the deployment (projects.json, BULLPEN-118), out of any run's reach, so Leon had no way to
 * act on "Let runs there change code". Bullpen now records that decision and applies it in code:
 *   - at startup every recorded project still `docs` in projects.json runs the normal code lifecycle (no docs-only check);
 *   - Kevin's answer on a blocked ticket of a docs project ("Let runs there change code") records the switch at once;
 *   - the ticket the decision was about goes back to Ready once, with the decision in its acceptance.
 * A protected project (src/dispatch-authority.ts, BULLPEN-175) never changes: a row naming one is ignored. Callers pass
 * isProtectedProject in (IsProtected), so this module stays outside that boundary (src/import-boundaries.test.ts).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/** isProtectedProject from src/dispatch-authority.ts. */
export type IsProtected = (project: ProjectConfig) => boolean;

const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';

/** An answer that lets runs of a docs project change code: "Let runs there change code", "Allow code changes there". */
const LET_CODE_PATTERN = /^(?:yes[,.:;!]?\s+)?(?:let|allow)\s+(?:(?:the\s+)?runs?|bullpen|coordinators?|it)\s+(?:there\s+|here\s+)?(?:to\s+)?change\s+(?:the\s+)?code(?:\s+(?:there|here|too|and\s+tests))?$|^(?:make\s+it\s+a\s+code\s+project|allow\s+code\s+changes(?:\s+there)?)$/i;

export function letsRunsChangeCode(answer: string): boolean {
  return LET_CODE_PATTERN.test(answer.trim().replace(/[\s.!]+$/, ''));
}

interface LifecycleRow {
  project: string;
  ticket: string | undefined;
  decision: string;
  decidedAt: string;
}

function rows(db: DatabaseSync, where = ''): LifecycleRow[] {
  return (db.prepare(`SELECT project, ticket, decision, decided_at FROM project_lifecycles ${where} ORDER BY project`).all() as Array<Record<string, unknown>>)
    .map((row) => ({
      project: String(row['project']),
      ticket: typeof row['ticket'] === 'string' && row['ticket'] !== '' ? row['ticket'] : undefined,
      decision: String(row['decision']),
      decidedAt: String(row['decided_at']),
    }));
}

/** The project a switch may apply to: a managed docs project that is not protected. */
function switchable(projects: readonly ProjectConfig[], name: string, isProtected: IsProtected): ProjectConfig | undefined {
  const project = projects.find((each) => each.name === name);
  return project === undefined || isProtected(project) ? undefined : project;
}

/**
 * Runs every recorded project the normal code lifecycle. The project objects are the ones every part of Bullpen holds,
 * so the change is seen everywhere at once. Returns the names switched.
 */
export function applyCodeLifecycles(db: DatabaseSync, projects: readonly ProjectConfig[], isProtected: IsProtected): string[] {
  return rows(db).flatMap((row) => {
    const project = switchable(projects, row.project, isProtected);
    if (project?.kind !== 'docs') return [];
    project.kind = 'code';
    return [project.name];
  });
}

/**
 * Kevin's answer let runs of `project` change code: record it and switch the project now. False (nothing recorded)
 * for a protected project or one that is not a docs project.
 */
export function recordCodeLifecycle(db: DatabaseSync, projects: readonly ProjectConfig[], isProtected: IsProtected, name: string, ticket: string, decision: string, now: Date): boolean {
  const project = switchable(projects, name, isProtected);
  if (project?.kind !== 'docs') return false;
  // The answer moves its own ticket to Ready, so there is nothing left to requeue.
  db.prepare(`INSERT INTO project_lifecycles (project, kind, ticket, decision, decided_at, requeued_at) VALUES (?, 'code', ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET ticket = excluded.ticket, decision = excluded.decision, decided_at = excluded.decided_at, requeued_at = excluded.requeued_at`)
    .run(project.name, ticket, decision, now.toISOString(), now.toISOString());
  project.kind = 'code';
  return true;
}

export interface RequeueDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  isProtected: IsProtected;
  /** isHumanOnlyTicket from src/dispatch-authority.ts: such a ticket is never moved. */
  isHumanOnly: (ticket: WorkbenchTicket) => boolean;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;
  now: () => Date;
}

function markRequeued(db: DatabaseSync, project: string, now: Date): void {
  db.prepare('UPDATE project_lifecycles SET requeued_at = ? WHERE project = ?').run(now.toISOString(), project);
}

/**
 * Moves each recorded decision's blocked ticket back to Ready, once, with Kevin's decision in its acceptance. A ticket
 * that is no longer blocked, is human-only or belongs to another project is left alone. A Workbench failure leaves the
 * row pending so the next start tries again. Returns the tickets moved.
 */
export async function requeueCodeLifecycleTickets(deps: RequeueDeps): Promise<string[]> {
  const moved: string[] = [];
  for (const row of rows(deps.db, 'WHERE requeued_at IS NULL')) {
    const project = switchable(deps.projects, row.project, deps.isProtected);
    if (project?.kind === 'code' && (await requeueRow(deps, project, row))) moved.push(row.ticket ?? '');
  }
  return moved;
}

/** Handles one pending row; true when its ticket moved. A failure is logged and leaves the row pending. */
async function requeueRow(deps: RequeueDeps, project: ProjectConfig, row: LifecycleRow): Promise<boolean> {
  try {
    const moved = row.ticket !== undefined && (await requeueTicket(deps, project, row, row.ticket));
    markRequeued(deps.db, row.project, deps.now());
    return moved;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ...(row.ticket === undefined ? {} : { ticket: row.ticket }), payload: { stage: 'code_lifecycle_requeue', message } });
    return false;
  }
}

/** Moves the decision's ticket to Ready when it is still blocked in that project; true when it moved. */
async function requeueTicket(deps: RequeueDeps, project: ProjectConfig, row: LifecycleRow, id: string): Promise<boolean> {
  const state = await deps.workbench.getTicketState(id);
  const { ticket } = state;
  if (ticket.projectId !== project.workbenchProject || ticket.status !== BLOCKED_STATUS || deps.isHumanOnly(ticket) || state.claimActive === true) return false;
  const line = `Kevin's decision (${row.decidedAt.slice(0, 10)}): "${row.decision}". ${project.name} runs now follow the normal code lifecycle and may change code and tests.`;
  const acceptance = ticket.acceptance.trim() === '' ? line : `${ticket.acceptance.trimEnd()}\n\n${line}`;
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: READY_STATUS, blocker: null, acceptance });
  try {
    await deps.workbench.comment(ticket.id, `${line} Bullpen cleared the blocker and moved the ticket to Ready.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ticket: ticket.id, payload: { stage: 'code_lifecycle_requeue_comment', message } });
  }
  return true;
}
