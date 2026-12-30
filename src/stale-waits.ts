import type { ProjectConfig } from './config.js';
import type { TaskListStatus, TicketBlocker, WorkbenchTaskDetail } from './clients/workbench.js';
import type { TicketEvent, TicketEventReader } from './clients/workbench-events.js';
import { errorMessage, isRecord } from './errors.js';
import { AUTO_DONE } from './history/finish.js';

export const STALE_WAIT_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const PLANNED_HOLD_AHEAD_MS = DAY_MS;
const UNKNOWN_OWNER = 'none recorded';
const BLOCKED = 'blocked';

const CLAIM_KINDS: ReadonlySet<string> = new Set(['claim', 'claim_recovered', 'claim_resumed', 'claim_transferred', 'claim_expired_requeued']);
const STATUS_KINDS: ReadonlySet<string> = new Set(['created', 'updated', 'release', 'block_expired', 'dependencies_released', 'review_decided', 'review_withdrawn', 'results_due']);
const MS_PER_SECOND = 1000;
const EVENT_READS_AT_ONCE = 5;

function bodyOf(event: TicketEvent): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(event.body);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function statusAfter(event: TicketEvent, status: string): string {
  if (CLAIM_KINDS.has(event.kind)) return 'in_progress';
  if (event.kind === AUTO_DONE) return 'done';
  if (!STATUS_KINDS.has(event.kind)) return status;
  const body = bodyOf(event);
  const next = body['status'] ?? body['to'];
  if (typeof next === 'string') return next;
  return event.kind === 'release' ? 'ready' : status;
}

export function blockedSince(events: readonly TicketEvent[]): Date | undefined {
  let status = 'ready';
  let since: number | undefined;
  for (const event of events) {
    const next = statusAfter(event, status);
    if (next !== BLOCKED) since = undefined;
    else if (status !== BLOCKED) since = event.createdAt;
    status = next;
  }
  return since === undefined ? undefined : new Date(since * MS_PER_SECOND);
}

export interface WaitSource {
  listEvents: TicketEventReader;
  projects: readonly Pick<ProjectConfig, 'workbenchProject'>[];
  inactiveProjects?: () => Promise<ReadonlySet<string>>;
  listTasks: (projectId: string, status: TaskListStatus) => Promise<WorkbenchTaskDetail[]>;
  onError: (message: string) => void;
  onUnlisted?: (message: string) => void;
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
      const message = `stale waits: ${project.workbenchProject} could not be listed: ${errorMessage(error)}`;
      source.onError(message);
      source.onUnlisted?.(message);
      return [];
    }
  }));
  return datedRows(source, perProject.flat().filter((task) => task.status === BLOCKED));
}

async function datedRow(source: WaitSource, task: WorkbenchTaskDetail): Promise<WaitRow> {
  const row = { ticket: task.id, blocker: task.listedBlocker ?? undefined };
  try {
    return { ...row, blockedSince: blockedSince(await source.listEvents(task.id)) };
  } catch (error) {
    source.onError(`stale waits: ${task.id} could not be dated: ${errorMessage(error)}`);
    return { ...row, blockedSince: undefined };
  }
}

async function datedRows(source: WaitSource, tasks: readonly WorkbenchTaskDetail[]): Promise<WaitRow[]> {
  const rows: WaitRow[] = [];
  for (let start = 0; start < tasks.length; start += EVENT_READS_AT_ONCE) {
    rows.push(...await Promise.all(tasks.slice(start, start + EVENT_READS_AT_ONCE).map((task) => datedRow(source, task))));
  }
  return rows;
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
  undated: number;
  overdue: string[];
  oldestTicket: string;
  nextAction: string;
  lastEvidence: string;
}

function isOverdue(row: WaitRow, now: Date): boolean {
  return row.blocker?.checkAfter !== undefined && row.blocker.checkAfter.getTime() < now.getTime();
}

function isPlannedHold(row: WaitRow, now: Date): boolean {
  return row.blocker?.checkAfter !== undefined && row.blocker.checkAfter.getTime() > now.getTime() + PLANNED_HOLD_AHEAD_MS;
}

function isStale(row: WaitRow, now: Date): boolean {
  if (isPlannedHold(row, now)) return false;
  if (row.blockedSince === undefined || isOverdue(row, now)) return true;
  return now.getTime() - row.blockedSince.getTime() >= STALE_WAIT_DAYS * DAY_MS;
}

function groupKey(row: WaitRow): string {
  const timed = row.blockedSince === undefined ? 'no-block-time' : 'timed';
  return `${row.blocker?.cause ?? 'unknown'}\u0000${row.blocker?.resolutionOwner ?? UNKNOWN_OWNER}\u0000${timed}`;
}

function groupOf(rows: readonly WaitRow[], now: Date): StaleWaitGroup {
  const oldestFirst = [...rows].sort((a, b) => (a.blockedSince?.getTime() ?? 0) - (b.blockedSince?.getTime() ?? 0));
  const first = oldestFirst[0] as WaitRow;
  const ages = rows.flatMap((row) => (row.blockedSince === undefined ? [] : [(now.getTime() - row.blockedSince.getTime()) / DAY_MS]));
  return {
    cause: first.blocker?.cause ?? 'unknown',
    owner: first.blocker?.resolutionOwner ?? UNKNOWN_OWNER,
    missingOwner: first.blocker?.resolutionOwner === undefined,
    tickets: rows.map((row) => row.ticket).sort(),
    oldestDays: ages.length === 0 ? undefined : Math.floor(Math.max(...ages)),
    inconclusive: rows.some((row) => row.blockedSince === undefined),
    undated: rows.filter((row) => row.blockedSince === undefined && !isOverdue(row, now)).length,
    overdue: rows.filter((row) => isOverdue(row, now)).map((row) => row.ticket).sort(),
    oldestTicket: first.ticket,
    nextAction: first.blocker?.resolutionAction ?? '',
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
