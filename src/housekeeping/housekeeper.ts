import type { DatabaseSync } from 'node:sqlite';
import { SerialQueue } from '../async.js';
import type { NoticeButton, Notifier } from '../messaging/notifier.js';
import { plainRefs } from '../messaging/plain-refs.js';
import { parseSchedule } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import { housekeepingJobName } from '../store/jobs.js';
import type { JobRunStatus } from '../store/jobs.js';
import type { HousekeepingContext, HousekeepingTask, Plan, Removable } from './task.js';

/**
 * BULLPEN-212: runs housekeeping tasks. Until Kevin has approved a task once, each scheduled run is a dry run: he gets
 * the list with two buttons and nothing is removed. His tap removes only what that list named (each safety rule checked
 * again first); from then on the task runs on its schedule by itself. One run at a time, taps included.
 */

const ACTOR = 'bullpen';
const TAP_PATTERN = /^hk:(\d+):(yes|no)$/;
const ALL_WEEKDAYS = 7;

export interface HousekeeperDeps {
  tasks: readonly HousekeepingTask[];
  context: HousekeepingContext;
  notifier: Pick<Notifier, 'notify' | 'editByRef'>;
  /** False while Kevin has paused autonomous work (`/revoke 0`): scheduled runs then do nothing. */
  autonomyAllowed: () => boolean;
}

interface Tally {
  removed: Removable[];
  kept: number;
  problems: string[];
}

interface StoredPlan {
  id: number;
  task: string;
  state: string;
  keys: string[];
}

export function isHousekeepingTap(data: string): boolean {
  return TAP_PATTERN.test(data);
}

function planRef(id: number): string {
  return `housekeeping:${id}`;
}

function toStoredPlan(row: Record<string, unknown>): StoredPlan {
  return { id: Number(row['id']), task: String(row['task']), state: String(row['state']), keys: JSON.parse(String(row['item_keys'])) as string[] };
}

function readPlan(db: DatabaseSync, id: number): StoredPlan | undefined {
  const row = db.prepare('SELECT id, task, state, item_keys FROM housekeeping_plans WHERE id = ?').get(id);
  return row === undefined ? undefined : toStoredPlan(row);
}

function openPlans(db: DatabaseSync, task: string): StoredPlan[] {
  return db.prepare("SELECT id, task, state, item_keys FROM housekeeping_plans WHERE task = ? AND state = 'open' ORDER BY id").all(task).map(toStoredPlan);
}

function isApproved(db: DatabaseSync, task: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM housekeeping_plans WHERE task = ? AND state = 'approved' LIMIT 1").get(task) !== undefined;
}

/** Moves an open plan to its final state; false when it was not open any more. */
function settlePlan(db: DatabaseSync, id: number, state: 'approved' | 'declined' | 'replaced', now: Date): boolean {
  return Number(db.prepare("UPDATE housekeeping_plans SET state = ?, decided_at = ? WHERE id = ? AND state = 'open'").run(state, now.toISOString(), id).changes) === 1;
}

function cadence(schedule: string): string {
  const parsed = parseSchedule(schedule);
  switch (parsed.kind) {
    case 'every': return `every ${parsed.minutes} minutes`;
    case 'monthly': return 'every month';
    case 'once': return 'once';
    case 'days':
      if (parsed.days.length === ALL_WEEKDAYS) return 'every day';
      return parsed.days.length === 1 ? 'every week' : `${parsed.days.length} times a week`;
    default: throw new Error('unknown schedule kind');
  }
}

/** The exact name when Kevin's plain-words filter leaves it alone, else its link (which the filter never touches). */
function itemLine(item: Removable): string {
  const line = `- ${item.label}`;
  return plainRefs(line) === line || item.link === undefined ? line : `- ${item.link}`;
}

function listByGroup(items: readonly Removable[]): string {
  const groups = new Map<string, Removable[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  return [...groups].map(([group, members]) => `${group} (${members.length})\n${members.map(itemLine).join('\n')}`).join('\n\n');
}

function proposalText(task: HousekeepingTask, items: readonly Removable[]): string {
  return [
    `Housekeeping wants to delete these ${items.length} (${task.title}). Nothing has been deleted yet.`,
    listByGroup(items),
    `If you say yes, these go now, and the same clean-up then runs by itself ${cadence(task.schedule)} without asking again.`,
  ].join('\n\n');
}

function resultText(task: HousekeepingTask, tally: Tally): string {
  const parts = [`Housekeeping (${task.title}): deleted ${tally.removed.length}.`];
  if (tally.kept > 0) parts.push(`Left ${tally.kept} alone because something about them changed since the list.`);
  if (tally.problems.length > 0) parts.push(`${tally.problems.length} could not be checked or deleted; the next run tries again.`);
  return parts.join(' ');
}

export class Housekeeper {
  private readonly queue = new SerialQueue();

  constructor(private readonly deps: HousekeeperDeps) {}

  /** The scheduler's runner for a `housekeeping-<task>` job. */
  runJob(jobName: string): Promise<JobRunStatus> {
    return this.queue.run(async () => {
      const task = this.deps.tasks.find((each) => housekeepingJobName(each.name) === jobName);
      if (task === undefined) throw new Error(`no housekeeping task for job ${jobName}`);
      if (!this.deps.autonomyAllowed()) return 'skipped';
      const plan = await task.plan(this.deps.context);
      const problems = isApproved(this.deps.context.db, task.name) ? await this.runApproved(task, plan) : await this.propose(task, plan);
      return problems.length > 0 ? 'error' : 'ok';
    });
  }

  /** Kevin's tap on a list's button (already past the owner gate), does nothing for any other button. */
  async tap(data: string): Promise<void> {
    const match = TAP_PATTERN.exec(data);
    if (match === null) return;
    const reply = await this.decide(Number(match[1]), match[2] === 'yes');
    await this.deps.notifier.notify({ kind: 'command_reply', text: reply });
  }

  private async decide(id: number, approved: boolean): Promise<string> {
    const { db, now } = this.deps.context;
    const plan = readPlan(db, id);
    const task = this.deps.tasks.find((each) => each.name === plan?.task);
    if (plan === undefined || task === undefined) return 'That button does not match any housekeeping list. Nothing was deleted.';
    if (!settlePlan(db, id, approved ? 'approved' : 'declined', now())) {
      return plan.state === 'replaced' ? 'A newer housekeeping list replaced that one. Nothing was deleted.' : 'You already answered that housekeeping list.';
    }
    this.log(task, { action: approved ? 'approved' : 'declined', plan: id }, 'kevin');
    if (!approved) return `Nothing was deleted. Housekeeping asks again with a fresh list at its next run (${cadence(task.schedule)}).`;
    return this.queue.run(() => this.applyApproved(task, plan));
  }

  private async applyApproved(task: HousekeepingTask, approved: StoredPlan): Promise<string> {
    const listed = new Set(approved.keys);
    const fresh = await task.plan(this.deps.context);
    const tally = await this.removeAll(task, fresh.removable.filter((item) => listed.has(item.key)));
    // What the fresh look no longer offers changed since the list, unless looking itself failed.
    const missing = approved.keys.filter((key) => !fresh.removable.some((item) => item.key === key)).length;
    if (fresh.problems.length > 0) this.logProblems(task, fresh.problems);
    const total: Tally = fresh.problems.length > 0
      ? { ...tally, problems: [...tally.problems, ...fresh.problems] }
      : { ...tally, kept: tally.kept + missing };
    return resultText(task, total);
  }

  private async runApproved(task: HousekeepingTask, plan: Plan): Promise<string[]> {
    this.logPlan(task, plan, 'run');
    const tally = await this.removeAll(task, plan.removable);
    if (tally.removed.length > 0) {
      const text = `${resultText(task, tally)}\n\n${listByGroup(tally.removed)}`;
      await this.deps.notifier.notify({ kind: 'job_report', text, ref: `housekeeping:${task.name}:${this.deps.context.now().toISOString()}`, noLinkPreview: true });
    }
    return [...plan.problems, ...tally.problems];
  }

  /** Dry run: sends Kevin the list. An unanswered list that would read the same is not sent again. */
  private async propose(task: HousekeepingTask, plan: Plan): Promise<string[]> {
    const { db, now } = this.deps.context;
    this.logPlan(task, plan, 'dry_run');
    const keys = plan.removable.map((item) => item.key).sort();
    const open = openPlans(db, task.name);
    if (keys.length === 0 || open.some((earlier) => JSON.stringify(earlier.keys) === JSON.stringify(keys))) return plan.problems;
    const id = Number(db.prepare("INSERT INTO housekeeping_plans (task, created_at, item_keys, state) VALUES (?, ?, ?, 'open')").run(task.name, now().toISOString(), JSON.stringify(keys)).lastInsertRowid);
    const buttons: NoticeButton[] = [{ label: `Delete these ${keys.length}`, data: `hk:${id}:yes` }, { label: 'Not now', data: `hk:${id}:no` }];
    try {
      await this.deps.notifier.notify({ kind: 'approval_request', text: proposalText(task, plan.removable), buttons, ref: planRef(id), noLinkPreview: true });
    } catch (error) {
      // Kevin never saw it: forgotten, so the next run sends its list rather than taking this one as asked.
      db.prepare('DELETE FROM housekeeping_plans WHERE id = ?').run(id);
      throw error;
    }
    for (const earlier of open) await this.replacePlan(earlier.id);
    return plan.problems;
  }

  private async replacePlan(id: number): Promise<void> {
    if (!settlePlan(this.deps.context.db, id, 'replaced', this.deps.context.now())) return;
    await this.deps.notifier.editByRef(planRef(id), (sentText) => `${sentText}\n\nA newer list replaced this one.`);
  }

  private async removeAll(task: HousekeepingTask, items: readonly Removable[]): Promise<Tally> {
    const tally: Tally = { removed: [], kept: 0, problems: [] };
    for (const item of items) {
      const outcome = await item.remove();
      if (outcome.kind === 'removed') {
        tally.removed.push(item);
        this.log(task, { action: 'removed', key: item.key });
      } else if (outcome.kind === 'kept') {
        tally.kept += 1;
        this.log(task, { action: 'kept', key: item.key, rule: outcome.rule });
      }
      if (outcome.kind !== 'kept' && outcome.problem !== undefined) tally.problems.push(outcome.problem);
    }
    if (tally.problems.length > 0) this.logProblems(task, tally.problems);
    return tally;
  }

  private logPlan(task: HousekeepingTask, plan: Plan, mode: 'dry_run' | 'run'): void {
    this.log(task, { action: 'planned', mode, removable: plan.removable.map((item) => item.key), kept: plan.kept });
    if (plan.problems.length > 0) this.logProblems(task, plan.problems);
  }

  private log(task: HousekeepingTask, payload: Record<string, unknown>, actor = ACTOR): void {
    const { db, redactor } = this.deps.context;
    appendEvent(db, redactor, { actor, kind: 'housekeeping', payload: { task: task.name, ...payload } });
  }

  private logProblems(task: HousekeepingTask, problems: readonly string[]): void {
    const { db, redactor } = this.deps.context;
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'housekeeping', task: task.name, problems } });
  }
}
