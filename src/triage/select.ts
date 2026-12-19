import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';

/** At most this many tickets are triaged per run. */
export const TRIAGE_BATCH_SIZE = 25;
const NEEDS_SPEC_STATUS = 'needs_spec';
const READY_STATUS = 'ready';
/**
 * BULLPEN-232: tickets created at or after this moment (epoch seconds; 2026-12-18 07:00 Toronto) are triaged when they
 * are needs_spec. Ready tickets skip triage (TRIAGE_READY_TICKETS). Older tickets follow the backfill rule in
 * docs/OPERATIONS.md ("Triage (Tess)"), so the existing backlog is never swept up in one run.
 */
export const TRIAGE_EVERY_TICKET_SINCE = Date.UTC(2026, 11, 18, 12, 0, 0) / 1000;
/**
 * Kevin chose "Skip triage" (2026-12-18): new Ready tickets go straight into the queue, with no model complexity check.
 * The code path stays for a later gate; flip this to bring Ready tickets back through triage.
 */
export const TRIAGE_READY_TICKETS = false;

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
 * A needs_spec ticket is triaged every time it is in needs_spec (Kevin's answers send tickets back there). A Ready
 * ticket is triaged only when TRIAGE_READY_TICKETS is on, then once, and only when it was created since
 * TRIAGE_EVERY_TICKET_SINCE. Other statuses were set by someone working the ticket, and a claimed ticket is being worked.
 */
function needsTriage(ticket: WorkbenchTaskDetail, triaged: ReadonlySet<string>, since: number, readyTickets: boolean): boolean {
  if (ticket.claimActive) return false;
  if (ticket.status === NEEDS_SPEC_STATUS) return true;
  return readyTickets && ticket.status === READY_STATUS && ticket.createdAt >= since && !triaged.has(ticket.id.toUpperCase());
}

function oldestFirst(a: TriageCandidate, b: TriageCandidate): number {
  if (a.ticket.createdAt !== b.ticket.createdAt) return a.ticket.createdAt - b.ticket.createdAt;
  return a.ticket.id.localeCompare(b.ticket.id);
}

/**
 * Every ticket triage should see across all projects: unclaimed needs_spec tickets, and (with TRIAGE_READY_TICKETS)
 * unclaimed Ready tickets created since `since` that triage never decided on (`triaged`: upper-case ids with a `triage` event).
 */
export function triageCandidates(projects: readonly ProjectTickets[], triaged: ReadonlySet<string>, since = TRIAGE_EVERY_TICKET_SINCE, readyTickets = TRIAGE_READY_TICKETS): TriageCandidate[] {
  return projects.flatMap((project) => project.open
    .filter((ticket) => needsTriage(ticket, triaged, since, readyTickets))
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
