import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';

/** At most this many backlog tickets are triaged per run, so the first runs clear the backlog in a few passes. */
export const TRIAGE_BATCH_SIZE = 25;
const BACKLOG_STATUS = 'backlog';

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

function isUnclaimedBacklog(ticket: WorkbenchTaskDetail): boolean {
  return ticket.status === BACKLOG_STATUS && !ticket.claimActive;
}

function oldestFirst(a: TriageCandidate, b: TriageCandidate): number {
  if (a.ticket.createdAt !== b.ticket.createdAt) return a.ticket.createdAt - b.ticket.createdAt;
  return a.ticket.id.localeCompare(b.ticket.id);
}

/** Every unclaimed backlog ticket across all projects. */
export function backlogCandidates(projects: readonly ProjectTickets[]): TriageCandidate[] {
  return projects.flatMap((project) => project.open
    .filter(isUnclaimedBacklog)
    .map((ticket) => ({ projectId: project.projectId, ticket })));
}

/**
 * The oldest candidates first (creation time, then id), at most `size`. Candidates of a low-urgency project
 * (a docs project's Workbench id) come after every other candidate, so code backlog is triaged first.
 */
export function oldestBatch(candidates: readonly TriageCandidate[], size: number, lowUrgencyProjects: ReadonlySet<string> = new Set()): TriageCandidate[] {
  const isLow = (candidate: TriageCandidate): boolean => lowUrgencyProjects.has(candidate.projectId);
  const urgentFirst = (a: TriageCandidate, b: TriageCandidate): number => {
    if (isLow(a) !== isLow(b)) return isLow(a) ? 1 : -1;
    return oldestFirst(a, b);
  };
  return [...candidates].sort(urgentFirst).slice(0, size);
}

/** Unclaimed backlog tickets across all projects, oldest first (creation time, then id), at most `size`. */
export function pickBatch(projects: readonly ProjectTickets[], size: number): TriageCandidate[] {
  return oldestBatch(backlogCandidates(projects), size);
}
