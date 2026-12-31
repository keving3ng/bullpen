import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { readResult } from '../read-result.js';
import { isFinalStatus } from '../workbench-contract.js';

export interface LogOwnerProject {
  name: string;
  workbenchProject: string;
}

export interface LogOwnerDeps {
  workbench: Pick<WorkbenchClient, 'createTicket' | 'comment' | 'getTicketState'>;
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
const GIVE_UP_REF = /^(healing:gave_up:.+):\d+$/;

function projectFor(deps: LogOwnerDeps, topic: string | undefined): string {
  if (topic === undefined) return deps.fallbackProject;
  return deps.projects.find((project) => project.name === topic)?.workbenchProject ?? deps.fallbackProject;
}

function firstTicket(row: Record<string, unknown> | undefined): string | undefined {
  const first = String(row?.['tickets'] ?? '').split(',')[0] ?? '';
  return first === '' ? undefined : first;
}

function earlierTicket(db: DatabaseSync, ref: string): string | undefined {
  return firstTicket(db.prepare("SELECT tickets FROM decision_queue WHERE kind = 'exception' AND ref = ? AND tickets != '' ORDER BY id DESC LIMIT 1").get(ref));
}

type Warn = (message: string) => void;

async function openTicketForSameGiveUp(deps: LogOwnerDeps, db: DatabaseSync, problem: LogProblem, warn: Warn): Promise<string | undefined> {
  const condition = GIVE_UP_REF.exec(problem.ref)?.[1];
  if (condition === undefined) return undefined;
  const ticket = firstTicket(
    db
      .prepare("SELECT tickets FROM decision_queue WHERE kind = 'exception' AND ref LIKE ? AND text = ? AND tickets != '' ORDER BY id DESC LIMIT 1")
      .get(`${condition}:%`, problem.text),
  );
  if (ticket === undefined) return undefined;
  const state = await deps.workbench.getTicketState(ticket).catch((cause: unknown) => {
    warn(`could not read ${ticket}, filing a new ticket: ${cause instanceof Error ? cause.message : String(cause)}`);
    return undefined;
  });
  return state === undefined || isFinalStatus(state.ticket.status) ? undefined : ticket;
}

async function isOpen(deps: LogOwnerDeps, ticket: string, warn: Warn): Promise<boolean> {
  const state = await readResult(() => deps.workbench.getTicketState(ticket));
  if (state.read) return !isFinalStatus(state.value.ticket.status);
  warn(`could not read ${ticket}, looking for another owner: ${state.error instanceof Error ? state.error.message : String(state.error)}`);
  return false;
}

function titleOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1)}\u2026`;
}

function keyOf(project: string, ref: string, replaced: string | undefined): string {
  const identity = [project, ref, ...(replaced === undefined ? [] : [replaced])].join('\n');
  return `leon-log-${createHash('sha256').update(identity).digest('hex').slice(0, KEY_HEX_CHARS)}`;
}

export async function ownerTicketFor(deps: LogOwnerDeps, db: DatabaseSync, problem: LogProblem, warn: Warn): Promise<string> {
  const replaced = earlierTicket(db, problem.ref);
  const isReplacedOpen = replaced !== undefined && (await isOpen(deps, replaced, warn));
  const earlier = isReplacedOpen ? replaced : await openTicketForSameGiveUp(deps, db, problem, warn);
  if (earlier !== undefined) {
    await deps.workbench.comment(earlier, `Happened again at ${problem.at}: ${problem.text}`);
    return earlier;
  }
  const project = projectFor(deps, problem.topic);
  const ticket = await deps.workbench.createTicket({
    projectId: project,
    title: `Leon log: ${titleOf(problem.text)}`,
    description: ['Bullpen reported this problem to Leon\'s log with no ticket, so this ticket owns it.', ...(replaced === undefined ? [] : [`It happened before on ${replaced}, which is closed or could not be read.`]), '', problem.text, '', `Log ref: ${problem.ref}`].join('\n'),
    acceptance: '- The problem is fixed, or the ticket says why it needs no fix.\n- The same log ref does not come back.',
    labels: [LOG_OWNER_LABEL],
    status: 'needs_spec',
    idempotencyKey: keyOf(project, problem.ref, replaced),
  });
  return ticket.id;
}
