import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from './config.js';
import type { TaskListStatus, TicketBlocker, WorkbenchTaskDetail } from './clients/workbench.js';
import { errorMessage } from './errors.js';

export const STALE_WAIT_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_OWNER = 'none recorded';
const BLOCKED = 'blocked';

export function blockedSince(db: DatabaseSync, ticket: string): Date | undefined {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM events WHERE kind = 'blocked' AND ticket = ?").get(ticket.toUpperCase());
  const ts = row?.['ts'];
  return typeof ts === 'string' ? new Date(ts) : undefined;
}

export interface WaitSource {
  db: DatabaseSync;
  projects: readonly Pick<ProjectConfig, 'workbenchProject'>[];
  inactiveProjects?: () => Promise<ReadonlySet<string>>;
  listTasks: (projectId: string, status: TaskListStatus) => Promise<WorkbenchTaskDetail[]>;
  onError: (message: string) => void;
}

export async function currentWaitRows(source: WaitSource): Promise<WaitRow[]> {
  const inactive = source.inactiveProjects === undefined ? new Set<string>() : await source.inactiveProjects();
  const seen = new Set<string>();
  const active = source.projects.filter((project) => {
    if (inactive.has(project.workbenchProject) || seen.has(project.workbenchProject)) return false;
    seen.add(project.workbenchProject);
    return true;
  });
  const perProject = await Promise.all(active.map(async (project) => {
    try {
      return await source.listTasks(project.workbenchProject, 'active');
    } catch (error) {
      source.onError(`stale waits: ${project.workbenchProject} could not be listed: ${errorMessage(error)}`);
      return [];
    }
  }));
  return perProject.flat()
    .filter((task) => task.status === BLOCKED)
    .map((task) => ({ ticket: task.id, blocker: task.listedBlocker ?? undefined, blockedSince: blockedSince(source.db, task.id) }));
}

export interface WaitRow {
  ticket: string;
  blocker: TicketBlocker | undefined;
  blockedSince: Date | undefined;
}

export interface StaleWaitGroup {
  cause: string;
  owner: string;
  missingOwner: boolean;
  tickets: string[];
  oldestDays: number | undefined;
  inconclusive: boolean;
  lastEvidence: string;
}

function isStale(row: WaitRow, now: Date): boolean {
  if (row.blockedSince === undefined) return true;
  return now.getTime() - row.blockedSince.getTime() >= STALE_WAIT_DAYS * DAY_MS;
}

function groupKey(row: WaitRow): string {
  const timed = row.blockedSince === undefined ? 'no-block-time' : 'timed';
  return `${row.blocker?.cause ?? 'unknown'}\u0000${row.blocker?.resolutionOwner ?? UNKNOWN_OWNER}\u0000${timed}`;
}

function groupOf(rows: readonly WaitRow[], now: Date): StaleWaitGroup {
  const first = rows[0] as WaitRow;
  const ages = rows.flatMap((row) => (row.blockedSince === undefined ? [] : [(now.getTime() - row.blockedSince.getTime()) / DAY_MS]));
  return {
    cause: first.blocker?.cause ?? 'unknown',
    owner: first.blocker?.resolutionOwner ?? UNKNOWN_OWNER,
    missingOwner: first.blocker?.resolutionOwner === undefined,
    tickets: rows.map((row) => row.ticket).sort(),
    oldestDays: ages.length === 0 ? undefined : Math.floor(Math.max(...ages)),
    inconclusive: rows.some((row) => row.blockedSince === undefined),
    lastEvidence: first.blocker?.reason ?? '',
  };
}

export function groupStaleWaits(rows: readonly WaitRow[], now: Date): StaleWaitGroup[] {
  const groups = new Map<string, WaitRow[]>();
  for (const row of rows.filter((candidate) => isStale(candidate, now))) {
    const key = groupKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()]
    .map((members) => groupOf(members, now))
    .sort((a, b) => (b.oldestDays ?? Number.MAX_SAFE_INTEGER) - (a.oldestDays ?? Number.MAX_SAFE_INTEGER));
}
