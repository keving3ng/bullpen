import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';

export interface LogOwnerProject {
  name: string;
  workbenchProject: string;
}

export interface LogOwnerDeps {
  workbench: Pick<WorkbenchClient, 'createTicket' | 'comment'>;
  projects: readonly LogOwnerProject[];
  fallbackProject: string;
}

export interface LogProblem {
  ref: string;
  topic: string | undefined;
  text: string;
  at: string;
}

const LOG_OWNER_LABEL = 'leon-log';
const TITLE_CHARS = 90;
const KEY_HEX_CHARS = 24;

function projectFor(deps: LogOwnerDeps, topic: string | undefined): string {
  if (topic === undefined) return deps.fallbackProject;
  return deps.projects.find((project) => project.name === topic)?.workbenchProject ?? deps.fallbackProject;
}

function earlierTicket(db: DatabaseSync, ref: string): string | undefined {
  const row = db
    .prepare("SELECT tickets FROM decision_queue WHERE kind = 'exception' AND ref = ? AND tickets != '' ORDER BY id DESC LIMIT 1")
    .get(ref);
  const first = String(row?.['tickets'] ?? '').split(',')[0] ?? '';
  return first === '' ? undefined : first;
}

function titleOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1)}\u2026`;
}

function keyOf(project: string, ref: string): string {
  return `leon-log-${createHash('sha256').update(`${project}\n${ref}`).digest('hex').slice(0, KEY_HEX_CHARS)}`;
}

export async function ownerTicketFor(deps: LogOwnerDeps, db: DatabaseSync, problem: LogProblem): Promise<string> {
  const earlier = earlierTicket(db, problem.ref);
  if (earlier !== undefined) {
    await deps.workbench.comment(earlier, `Happened again at ${problem.at}: ${problem.text}`);
    return earlier;
  }
  const project = projectFor(deps, problem.topic);
  const ticket = await deps.workbench.createTicket({
    projectId: project,
    title: `Leon log: ${titleOf(problem.text)}`,
    description: ['Bullpen reported this problem to Leon\'s log with no ticket, so this ticket owns it.', '', problem.text, '', `Log ref: ${problem.ref}`].join('\n'),
    acceptance: '- The problem is fixed, or the ticket says why it needs no fix.\n- The same log ref does not come back.',
    labels: [LOG_OWNER_LABEL],
    status: 'needs_spec',
    idempotencyKey: keyOf(project, problem.ref),
  });
  return ticket.id;
}
