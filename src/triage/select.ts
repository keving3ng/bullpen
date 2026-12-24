import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';
import { createHash } from 'node:crypto';
import { UNDECIDED_ACTION, UNDECIDED_LABEL } from './decision.js';

/** At most this many tickets are triaged per run. */
export const TRIAGE_BATCH_SIZE = 25;
const NEEDS_SPEC_STATUS = 'needs_spec';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
/**
 * BULLPEN-232: every open ticket created at or after this moment (epoch seconds; 2026-12-20 01:00 Toronto, when
 * Kevin's "every ticket is triaged" rule was turned on) is triaged, Ready ones included. Older tickets follow the
 * backfill rule in docs/OPERATIONS.md ("Triage (Tess)"), so the existing backlog is never swept up in one run.
 */
export const TRIAGE_EVERY_TICKET_SINCE = Date.UTC(2026, 11, 20, 6, 0, 0) / 1000;

export type TriageListing = Pick<WorkbenchClient, 'listProjects' | 'listTasks'>;

/** One Workbench project's open tickets (every status but done and cancelled). */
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
  failures: ProjectListingFailure[];
}

/** Every Workbench project, not only Bullpen's managed ones. A project that cannot be listed is reported and skipped. */
export async function gatherOpenTickets(workbench: TriageListing): Promise<GatheredTickets> {
  const gathered: GatheredTickets = { projects: [], failures: [] };
  for (const project of await workbench.listProjects()) {
    try {
      gathered.projects.push({ projectId: project.id, open: await workbench.listTasks(project.id, 'active') });
    } catch (error) {
      gathered.failures.push({ projectId: project.id, error });
    }
  }
  return gathered;
}

/**
 * A needs_spec ticket is triaged every time it is in needs_spec (Kevin's answers send tickets back there), except one parked with unreadable labels, which waits for a text change. A Ready
 * ticket is triaged once, and only when it was created since TRIAGE_EVERY_TICKET_SINCE. Other statuses were set by someone working the ticket, and a claimed ticket is being worked.
 */
/** Blocked on the open point Tess could not decide, and not on Kevin's or anyone else's blocker. */
function isWaitingOnTess(ticket: WorkbenchTaskDetail): boolean {
  const blocker = ticket.listedBlocker;
  return ticket.status === BLOCKED_STATUS && ticket.labels.includes(UNDECIDED_LABEL)
    && blocker?.resolutionOwner === 'agent' && blocker.resolutionAction === UNDECIDED_ACTION;
}

/** The ticket's text (title, description, acceptance), hashed: what Tess reads. Workbench's weekly sweep moves the version, not the text. */
export function ticketTextFingerprint(ticket: WorkbenchTaskDetail): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

function needsTriage(ticket: WorkbenchTaskDetail, triaged: ReadonlySet<string>, since: number, undecided: ReadonlyMap<string, string>): boolean {
  if (ticket.claimActive) return false;
  // Unreadable labels: Tess parked it here after deciding it could not choose. It is not looked at again until its text
  // changes, or until its labels can be read (then it is decided on the next run).
  if (ticket.status === NEEDS_SPEC_STATUS && ticket.labelsUnreadable === true) return undecided.get(ticket.id.toUpperCase()) !== ticketTextFingerprint(ticket);
  if (ticket.status === NEEDS_SPEC_STATUS) return true;
  // Tess could not decide its open point: it is looked at again only once its text has changed since then.
  if (isWaitingOnTess(ticket)) return undecided.get(ticket.id.toUpperCase()) !== ticketTextFingerprint(ticket);
  return ticket.status === READY_STATUS && ticket.createdAt >= since && !triaged.has(ticket.id.toUpperCase());
}

function oldestFirst(a: TriageCandidate, b: TriageCandidate): number {
  if (a.ticket.createdAt !== b.ticket.createdAt) return a.ticket.createdAt - b.ticket.createdAt;
  return a.ticket.id.localeCompare(b.ticket.id);
}

/**
 * Every ticket triage should see across all projects: unclaimed needs_spec tickets, and
 * unclaimed Ready tickets created since `since` that triage never decided on (`triaged`: upper-case ids with a `triage` event).
 */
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

/**
 * The oldest candidates first (creation time, then id), at most `size`. Candidates of a low-urgency project
 * (a docs project's Workbench id) come after every other candidate, so code tickets are triaged first.
 */
export function oldestBatch(candidates: readonly TriageCandidate[], size: number, lowUrgencyProjects: ReadonlySet<string> = new Set()): TriageCandidate[] {
  const isLow = (candidate: TriageCandidate): boolean => lowUrgencyProjects.has(candidate.projectId);
  const urgentFirst = (a: TriageCandidate, b: TriageCandidate): number => {
    if (isLow(a) !== isLow(b)) return isLow(a) ? 1 : -1;
    return oldestFirst(a, b);
  };
  return [...candidates].sort(urgentFirst).slice(0, size);
}
