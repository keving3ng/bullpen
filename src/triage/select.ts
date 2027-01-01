import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';
import { createHash } from 'node:crypto';
import { QUESTION_PENDING_LABEL } from '../ask-first-labels.js';
import { UNREACHABLE_LABEL } from '../unreachable-label.js';
import { UNDECIDED_ACTION, UNDECIDED_LABEL } from './decision.js';

export const TRIAGE_BATCH_SIZE = 25;
const NEEDS_SPEC_STATUS = 'needs_spec';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
export const TRIAGE_EVERY_TICKET_SINCE = Date.UTC(2026, 11, 20, 6, 0, 0) / 1000;

export type TriageListing = Pick<WorkbenchClient, 'listProjects' | 'listTasks'>;

export interface ProjectTickets {
  projectId: string;
  open: WorkbenchTaskDetail[];
}

export interface TriageCandidate {
  projectId: string;
  ticket: WorkbenchTaskDetail;
}

export interface ProjectListingFailure {
  projectId: string;
  error: unknown;
}

export interface GatheredTickets {
  projects: ProjectTickets[];
  triageable: ProjectTickets[];
  failures: ProjectListingFailure[];
}

export async function gatherOpenTickets(workbench: TriageListing): Promise<GatheredTickets> {
  const gathered: Omit<GatheredTickets, 'triageable'> = { projects: [], failures: [] };
  const listed = await workbench.listProjects();
  for (const project of listed) {
    try {
      gathered.projects.push({ projectId: project.id, open: await workbench.listTasks(project.id, 'active') });
    } catch (error) {
      gathered.failures.push({ projectId: project.id, error });
    }
  }
  const active = new Set(listed.filter((project) => project.status === 'active').map((project) => project.id));
  return { ...gathered, triageable: gathered.projects.filter((project) => active.has(project.projectId)) };
}

const KEVIN_OWNERS: readonly string[] = ['user', 'shared'];

function isWaitingOnTess(ticket: WorkbenchTaskDetail): boolean {
  const blocker = ticket.listedBlocker;
  return ticket.status === BLOCKED_STATUS && ticket.labels.includes(UNDECIDED_LABEL)
    && blocker?.resolutionOwner === 'agent' && blocker.resolutionAction === UNDECIDED_ACTION;
}

export function ticketTextFingerprint(ticket: Pick<WorkbenchTaskDetail, 'title' | 'description' | 'acceptance'>): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

function needsTriage(ticket: WorkbenchTaskDetail, triaged: ReadonlySet<string>, since: number, undecided: ReadonlyMap<string, string>): boolean {
  if (ticket.claimActive || ticket.labels.includes(UNREACHABLE_LABEL)) return false;
  if (ticket.status === NEEDS_SPEC_STATUS && KEVIN_OWNERS.includes(ticket.listedBlocker?.resolutionOwner ?? '')) return false;
  if (ticket.status === NEEDS_SPEC_STATUS && ticket.labelsUnreadable === true) return undecided.get(ticket.id.toUpperCase()) !== ticketTextFingerprint(ticket);
  if (ticket.status === NEEDS_SPEC_STATUS) return true;
  if (ticket.status === READY_STATUS && ticket.labels.includes(QUESTION_PENDING_LABEL)) return true;
  if (isWaitingOnTess(ticket)) return undecided.get(ticket.id.toUpperCase()) !== ticketTextFingerprint(ticket);
  return ticket.status === READY_STATUS && ticket.createdAt >= since && !triaged.has(ticket.id.toUpperCase());
}

function oldestFirst(a: TriageCandidate, b: TriageCandidate): number {
  if (a.ticket.createdAt !== b.ticket.createdAt) return a.ticket.createdAt - b.ticket.createdAt;
  return a.ticket.id.localeCompare(b.ticket.id);
}

export function triageCandidates(
  projects: readonly ProjectTickets[],
  triaged: ReadonlySet<string>,
  since = TRIAGE_EVERY_TICKET_SINCE,
  undecided: ReadonlyMap<string, string> = new Map(),
): TriageCandidate[] {
  return projects.flatMap((project) => project.open
    .filter((ticket) => needsTriage(ticket, triaged, since, undecided))
    .map((ticket) => ({ projectId: project.projectId, ticket })));
}

export function oldestBatch(candidates: readonly TriageCandidate[], size: number, lowUrgencyProjects: ReadonlySet<string> = new Set()): TriageCandidate[] {
  const isLow = (candidate: TriageCandidate): boolean => lowUrgencyProjects.has(candidate.projectId);
  const urgentFirst = (a: TriageCandidate, b: TriageCandidate): number => {
    if (isLow(a) !== isLow(b)) return isLow(a) ? 1 : -1;
    return oldestFirst(a, b);
  };
  return [...candidates].sort(urgentFirst).slice(0, size);
}
