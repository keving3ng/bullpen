import { NEXT_AGENT_NOTE } from './clients/comment-parts.js';
import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { appendEvent } from './store/events.js';
import { whenOnKevinsList, withdrawnBecause } from './off-kevin-list.js';
import type { Redactor } from './store/redact.js';

export type IsProtected = (project: ProjectConfig) => boolean;

const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';

const LET_CODE_PATTERN = /^(?:yes[,.:;!]?\s+)?(?:let|allow)\s+(?:(?:the\s+)?runs?|bullpen|coordinators?|it)\s+(?:there\s+|here\s+)?(?:to\s+)?change\s+(?:the\s+)?code(?:\s+(?:there|here|too|and\s+tests))?$|^(?:make\s+it\s+a\s+code\s+project|allow\s+code\s+changes(?:\s+there)?)$/i;

export function letsRunsChangeCode(answer: string): boolean {
  return LET_CODE_PATTERN.test(answer.trim().replace(/[\s.!]+$/, ''));
}

interface LifecycleRow {
  project: string;
  ticket: string | undefined;
  decision: string;
  decidedAt: string;
  blocker: string | undefined;
}

function rows(db: DatabaseSync, where = ''): LifecycleRow[] {
  return (db.prepare(`SELECT project, ticket, decision, decided_at, blocker FROM project_lifecycles ${where} ORDER BY project`).all() as Array<Record<string, unknown>>)
    .map((row) => ({
      project: String(row['project']),
      ticket: typeof row['ticket'] === 'string' && row['ticket'] !== '' ? row['ticket'] : undefined,
      decision: String(row['decision']),
      decidedAt: String(row['decided_at']),
      blocker: typeof row['blocker'] === 'string' ? row['blocker'] : undefined,
    }));
}

function switchable(projects: readonly ProjectConfig[], name: string, isProtected: IsProtected): ProjectConfig | undefined {
  const project = projects.find((each) => each.name === name);
  return project === undefined || isProtected(project) ? undefined : project;
}

export function applyCodeLifecycles(db: DatabaseSync, projects: readonly ProjectConfig[], isProtected: IsProtected): string[] {
  return rows(db).flatMap((row) => {
    const project = switchable(projects, row.project, isProtected);
    if (project?.kind !== 'docs') return [];
    project.kind = 'code';
    return [project.name];
  });
}

export function recordCodeLifecycle(db: DatabaseSync, projects: readonly ProjectConfig[], isProtected: IsProtected, name: string, ticket: string, decision: string, blocker: string | undefined, now: Date): boolean {
  const project = switchable(projects, name, isProtected);
  if (project?.kind !== 'docs') return false;
  db.prepare(`INSERT INTO project_lifecycles (project, kind, ticket, decision, decided_at, requeued_at, blocker) VALUES (?, 'code', ?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET ticket = excluded.ticket, decision = excluded.decision, decided_at = excluded.decided_at, requeued_at = excluded.requeued_at, blocker = excluded.blocker`)
    .run(project.name, ticket, decision, now.toISOString(), now.toISOString(), blocker ?? null);
  project.kind = 'code';
  return true;
}

function isAnsweredBlocker(state: TicketState, row: LifecycleRow, redactor: Redactor): boolean {
  const live = state.blocker?.reason;
  return row.blocker !== undefined && live !== undefined && redactor.redact(live) === row.blocker;
}

export interface RequeueDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  isProtected: IsProtected;
  isHumanOnly: (ticket: WorkbenchTicket) => boolean;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;
  now: () => Date;
}

function markRequeued(db: DatabaseSync, project: string, now: Date): void {
  db.prepare('UPDATE project_lifecycles SET requeued_at = ? WHERE project = ?').run(now.toISOString(), project);
}

export async function requeueCodeLifecycleTickets(deps: RequeueDeps): Promise<string[]> {
  const moved: string[] = [];
  for (const row of rows(deps.db, 'WHERE requeued_at IS NULL')) {
    const project = switchable(deps.projects, row.project, deps.isProtected);
    if (project?.kind === 'code' && (await requeueRow(deps, project, row))) moved.push(row.ticket ?? '');
  }
  return moved;
}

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

async function requeueTicket(deps: RequeueDeps, project: ProjectConfig, row: LifecycleRow, id: string): Promise<boolean> {
  const state = await deps.workbench.getTicketState(id);
  const { ticket } = state;
  if (ticket.projectId !== project.workbenchProject || ticket.status !== BLOCKED_STATUS || deps.isHumanOnly(ticket) || state.claimActive === true || !isAnsweredBlocker(state, row, deps.redactor)) return false;
  const line = `Kevin's decision (${row.decidedAt.slice(0, 10)}): "${row.decision}". ${project.name} runs now follow the normal code lifecycle and may change code and tests.`;
  const acceptance = ticket.acceptance.trim() === '' ? line : `${ticket.acceptance.trimEnd()}\n\n${line}`;
  const answered = withdrawnBecause(deps.redactor, `Kevin already answered on ${row.decidedAt.slice(0, 10)}: "${row.decision}". Bullpen is applying that answer.`);
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: READY_STATUS, blocker: null, acceptance, ...whenOnKevinsList(state, answered) });
  try {
    await deps.workbench.comment(ticket.id, `${line} Bullpen cleared the blocker and moved the ticket to Ready.`, NEXT_AGENT_NOTE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ticket: ticket.id, payload: { stage: 'code_lifecycle_requeue_comment', message } });
  }
  return true;
}
