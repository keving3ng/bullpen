import { isRecord } from '../errors.js';
import { finishOf, statusSetBy } from './finish.js';
import type { Finish } from './finish.js';
import type { DoneTask, TaskEvent } from './records.js';
import { secondsWaitingOnKevin } from './waiting.js';

/**
 * BULLPEN-96: one shipped change per ticket, dated when it landed, as kgeng.dev src/lib/outputCity/history.ts groups
 * commits. That file reads git only; the ticket exclusions are the SITE-36 preview's: imported or historical tickets,
 * research and proposals, read-only audits, umbrella tickets (their parts count) and tickets whose log shows no
 * finish. The preview also dropped a hand-picked list of tickets, which is not repeated here.
 */
const IMPORT_LABELS = new Set(['imported', 'historical']);
const NOT_A_CHANGE_TYPES = new Set(['research', 'proposal']);
const AUDIT_TITLE = /^read-only working-tree audit/i;
const COORDINATOR_PREFIX = 'bullpen-coord-';
const SECONDS_PER_HOUR = 3_600;
const MS_PER_SECOND = 1_000;
/** Workbench logs a retroactive close and its move to done in one write. */
const SAME_WRITE_SECONDS = 1;
const HOUR_DECIMALS = 100;
const COST_DECIMALS = 10_000;
const FINISHED = new Set(['review', 'done']);

export const UNKNOWN = 'unknown';
export type Known<T> = T | typeof UNKNOWN;

/** One change: ids and numbers only, never ticket text. */
export interface ShippedChange {
  ticket: string;
  project: string;
  shipped_at: string;
  idea_to_live_hours: Known<number>;
  waiting_on_kevin_hours: Known<number>;
  reworked: Known<boolean>;
  claude_cost_usd: Known<number>;
}

/** What Bullpen's own database knows. */
export interface BullpenRecords {
  /** Cost of each run per ticket; null for a run whose cost is not fully known. */
  runCosts: ReadonlyMap<string, (number | null)[]>;
  /** Tickets that waited for a start approval in keg-stamper, whose answer time Bullpen does not record. */
  startApprovals: ReadonlySet<string>;
}

export function rounded(value: number, scale: number): number {
  return Math.round(value * scale) / scale;
}

function hours(seconds: number): number {
  return rounded(seconds / SECONDS_PER_HOUR, HOUR_DECIMALS);
}

/** A block for failed verification: it may mean the work was redone, or only that someone had to look. */
function failedVerification(event: TaskEvent): boolean {
  const blocker = event.data['blocker'];
  return statusSetBy(event) === 'blocked' && isRecord(blocker) && blocker['cause'] === 'verification';
}

/**
 * True when sent back after being handed in or called done, or picked up again after failing verification. Unknown
 * when it failed verification and nothing shows whether more work followed.
 */
function reworkOf(events: TaskEvent[]): Known<boolean> {
  let handedIn = false;
  let failed = false;
  for (const event of events) {
    if (failed && event.kind === 'claim') return true;
    failed ||= failedVerification(event);
    const status = statusSetBy(event);
    if (status === undefined) continue;
    if (handedIn && !FINISHED.has(status)) return true;
    handedIn = FINISHED.has(status) && event.kind !== 'created';
  }
  return failed ? UNKNOWN : false;
}

/** Claude spend on a ticket, unknown unless every piece of work on it is a Bullpen run that reported a cost. */
function claudeCost(ticket: string, events: TaskEvent[], records: BullpenRecords): Known<number> {
  const costs = records.runCosts.get(ticket) ?? [];
  // A claim or a close by anyone else means some of the work may have no Bullpen run.
  const workedElsewhere = events.some(
    (event) => (event.kind.startsWith('claim') || statusSetBy(event) === 'done') && !event.actor.startsWith(COORDINATOR_PREFIX),
  );
  if (costs.length === 0 || workedElsewhere) return UNKNOWN;
  let total = 0;
  for (const cost of costs) {
    if (cost === null) return UNKNOWN;
    total += cost;
  }
  // No spend at all means no attempt ever started: nothing says what the work cost.
  return total === 0 ? UNKNOWN : rounded(total, COST_DECIMALS);
}

/** Closed after the fact by someone other than a coordinator: the date is when it was written down, not when it went live. */
function closedLaterByHand(events: TaskEvent[], doneAt: number): boolean {
  return events.some(
    (event) => event.kind === 'completed_retroactively' && !event.actor.startsWith(COORDINATOR_PREFIX)
      && Math.abs(doneAt - event.at) < SAME_WRITE_SECONDS,
  );
}

function changeOf(task: DoneTask, events: TaskEvent[], finish: Finish, records: BullpenRecords): ShippedChange {
  const waited = records.startApprovals.has(task.id) ? undefined : secondsWaitingOnKevin(events, finish.doneAt);
  const created = task.createdAt;
  const undated = (created !== undefined && created > finish.shippedAt) || closedLaterByHand(events, finish.doneAt);
  return {
    ticket: task.id,
    project: task.projectId,
    shipped_at: new Date(finish.shippedAt * MS_PER_SECOND).toISOString(),
    idea_to_live_hours: created === undefined || undated ? UNKNOWN : hours(finish.shippedAt - created),
    waiting_on_kevin_hours: waited === undefined ? UNKNOWN : hours(waited),
    reworked: reworkOf(events),
    claude_cost_usd: claudeCost(task.id, events, records),
  };
}

function notAChange(task: DoneTask, umbrellas: ReadonlySet<string>): boolean {
  if (task.labels.some((label) => IMPORT_LABELS.has(label))) return true;
  return NOT_A_CHANGE_TYPES.has(task.workType) || AUDIT_TITLE.test(task.title) || umbrellas.has(task.id);
}

function isChange(task: DoneTask, umbrellas: ReadonlySet<string>): boolean {
  return !notAChange(task, umbrellas) && task.completedAt !== undefined;
}

function umbrellasOf(tasks: DoneTask[]): Set<string> {
  return new Set(tasks.flatMap((task) => (task.parentId === undefined ? [] : [task.parentId])));
}

/** BULLPEN-267: done tickets the scoreboard never counts as a change (imports, research, audits, umbrellas). */
export function notChanges(tasks: DoneTask[]): Set<string> {
  const umbrellas = umbrellasOf(tasks);
  return new Set(tasks.filter((task) => notAChange(task, umbrellas)).map((task) => task.id));
}

function byTask(events: TaskEvent[]): Map<string, TaskEvent[]> {
  const grouped = new Map<string, TaskEvent[]>();
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    const list = grouped.get(event.taskId);
    if (list === undefined) grouped.set(event.taskId, [event]);
    else list.push(event);
  }
  return grouped;
}

/** Every shipped change, oldest first. */
export function shippedChanges(tasks: DoneTask[], events: TaskEvent[], records: BullpenRecords): ShippedChange[] {
  const umbrellas = umbrellasOf(tasks);
  const grouped = byTask(events);
  // Offset paging can return a task twice when another finishes between pages.
  const unique = [...new Map(tasks.map((task) => [task.id, task])).values()];
  const changes = unique.flatMap((task) => {
    const own = grouped.get(task.id) ?? [];
    const finish = finishOf(own);
    return finish === undefined || !isChange(task, umbrellas) ? [] : [changeOf(task, own, finish, records)];
  });
  return changes.sort((a, b) => a.shipped_at.localeCompare(b.shipped_at));
}
