import type { DatabaseSync } from 'node:sqlite';
import { primaryAuditSchedule, SELF_AUDIT_JOB, SELF_AUDIT_WEEKLY_JOB, WEEKLY_AUDIT_SCHEDULE } from '../audit/phase.js';
import type { FactoryPhase } from '../audit/phase.js';
import { SHADOW_JUDGE_JOB, SHADOW_JUDGE_SCHEDULE } from '../shadow/settings.js';

export type JobKind =
  | 'heartbeat' | 'brief' | 'digest' | 'overnight_kickoff' | 'rotation' | 'prompt' | 'audit' | 'blog' | 'triage' | 'shadow_judge'
  | 'boardroom_asks' | 'housekeeping';
export type JobDelivery = 'telegram' | 'none';
export type JobRunStatus = 'ok' | 'skipped' | 'error';

export interface Job {
  id: number;
  name: string;
  kind: JobKind;
  schedule: string;
  prompt: string;
  delivery: JobDelivery;
  active: boolean;
  directiveId: number | undefined;
  lastFireAt: string | undefined;
  /** Outcome of the latest fire time; undefined before the first. Not part of what callers insert. */
  lastStatus?: JobRunStatus | undefined;
}

interface SeedJob {
  name: string;
  kind: JobKind;
  schedule: string;
  delivery: JobDelivery;
}

const HEARTBEAT_JOB_NAME = 'heartbeat';
/** The seed job that runs the secret rotation runner (daily 03:30, and once after a fresh deploy). */
export const ROTATION_JOB_NAME = 'secret-rotation';
/** Tess's triage of needs_spec tickets (the job name is stored in live databases, so it keeps the old word): every 30 minutes, paused and resumed by Kevin's /triage off and /triage on. */
export const TRIAGE_JOB_NAME = 'backlog-triage';
/** BULLPEN-220: the job that posts open Boardroom Asks (every minute). */
export const BOARDROOM_ASKS_JOB_NAME = 'boardroom-asks';
/** Scheduler intervals are 5, 10, 15, 20, 30 or 60 minutes; anything else is refused at start. */
const BOARDROOM_ASKS_SCHEDULE = 'every 5m';
const SEED_JOBS: SeedJob[] = [
  { name: HEARTBEAT_JOB_NAME, kind: 'heartbeat', schedule: '', delivery: 'none' },
  { name: 'morning-brief', kind: 'brief', schedule: 'days mon,tue,wed,thu,fri,sat 08:00', delivery: 'telegram' },
  { name: 'weekly-digest', kind: 'digest', schedule: 'days sun 08:00', delivery: 'telegram' },
  { name: 'overnight-kickoff', kind: 'overnight_kickoff', schedule: 'daily 23:00', delivery: 'none' },
  { name: ROTATION_JOB_NAME, kind: 'rotation', schedule: 'daily 03:30', delivery: 'none' },
  // Task B14: the weekly audit, and its nightly retries (until Monday 07:00) after a pacer denial.
  { name: SELF_AUDIT_JOB, kind: 'audit', schedule: WEEKLY_AUDIT_SCHEDULE, delivery: 'none' },
  { name: 'self-audit-retry', kind: 'audit', schedule: 'days sun,mon 01:00', delivery: 'none' },
  { name: TRIAGE_JOB_NAME, kind: 'triage', schedule: 'every 30m', delivery: 'none' },
  // BULLPEN-220: open Boardroom Asks are posted to the Boardroom topic (BULLPEN-221), once per version.
  { name: BOARDROOM_ASKS_JOB_NAME, kind: 'boardroom_asks', schedule: BOARDROOM_ASKS_SCHEDULE, delivery: 'none' },
];
const SEED_PROMPT = '';

const JOB_COLUMNS = 'id, name, kind, schedule, prompt, delivery, active, directive_id, last_fire_at, last_status';

function toRunStatus(value: unknown): JobRunStatus | undefined {
  return value === 'ok' || value === 'skipped' || value === 'error' ? value : undefined;
}

function toJob(row: Record<string, unknown>): Job {
  return {
    id: Number(row['id']),
    name: String(row['name']),
    kind: String(row['kind']) as JobKind,
    schedule: String(row['schedule']),
    prompt: String(row['prompt']),
    delivery: row['delivery'] === 'telegram' ? 'telegram' : 'none',
    active: Number(row['active']) === 1,
    directiveId: row['directive_id'] === null ? undefined : Number(row['directive_id']),
    lastFireAt: row['last_fire_at'] === null ? undefined : String(row['last_fire_at']),
    lastStatus: toRunStatus(row['last_status']),
  };
}

/** Inserts the pinned seed jobs if absent. Only the heartbeat schedule is refreshed; `active` is never touched. */
export function seedBuiltinJobs(db: DatabaseSync, heartbeatMinutes: number): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, ?, ?, ?, ?, 1)',
  );
  for (const seed of SEED_JOBS) {
    const schedule = seed.name === HEARTBEAT_JOB_NAME ? `every ${heartbeatMinutes}m` : seed.schedule;
    insert.run(seed.name, seed.kind, schedule, SEED_PROMPT, seed.delivery);
  }
  db.prepare('UPDATE jobs SET schedule = ? WHERE name = ?').run(`every ${heartbeatMinutes}m`, HEARTBEAT_JOB_NAME);
  // A live row keeps its schedule from the first seed, so the Ask job's interval is rewritten here on every start.
  db.prepare('UPDATE jobs SET schedule = ? WHERE name = ?').run(BOARDROOM_ASKS_SCHEDULE, BOARDROOM_ASKS_JOB_NAME);
}

/** Task B15: the opt-in blog job. Its row exists only while BULLPEN_BLOG_SCHEDULE is set. */
export const BLOG_JOB_NAME = 'blog-draft';

/**
 * BULLPEN-130: applies FACTORY_PHASE to the audit jobs. Seed jobs are insert-if-absent, so a live `self-audit` row
 * keeps its old schedule unless it is rewritten here on every start: early is daily 03:00 plus a Saturday
 * `self-audit-weekly` roll-up; mature is the weekly `self-audit` alone (the roll-up row is removed). `active` is never touched.
 */
export function syncAuditJobs(db: DatabaseSync, phase: FactoryPhase): void {
  db.prepare("UPDATE jobs SET schedule = ? WHERE name = ? AND kind = 'audit'").run(primaryAuditSchedule(phase), SELF_AUDIT_JOB);
  if (phase === 'mature') {
    db.prepare("DELETE FROM jobs WHERE name = ? AND kind = 'audit'").run(SELF_AUDIT_WEEKLY_JOB);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'audit', ?, ?, 'none', 1)")
    .run(SELF_AUDIT_WEEKLY_JOB, WEEKLY_AUDIT_SCHEDULE, SEED_PROMPT);
  db.prepare("UPDATE jobs SET schedule = ? WHERE name = ? AND kind = 'audit'").run(WEEKLY_AUDIT_SCHEDULE, SELF_AUDIT_WEEKLY_JOB);
}

/**
 * BULLPEN-129: the nightly shadow judge. Its row exists only while shadow mode is on for some function (BULLPEN_SHADOW),
 * so an unset setting means no job at all. `active` is never touched.
 */
export function syncShadowJudgeJob(db: DatabaseSync, shadowOn: boolean): void {
  if (!shadowOn) {
    db.prepare("DELETE FROM jobs WHERE name = ? AND kind = 'shadow_judge'").run(SHADOW_JUDGE_JOB);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'shadow_judge', ?, ?, 'none', 1)")
    .run(SHADOW_JUDGE_JOB, SHADOW_JUDGE_SCHEDULE, SEED_PROMPT);
}

const HOUSEKEEPING_JOB_PREFIX = 'housekeeping-';

export function housekeepingJobName(task: string): string {
  return `${HOUSEKEEPING_JOB_PREFIX}${task}`;
}

/** BULLPEN-212: one job per housekeeping task, on the task's own schedule; a task that is gone loses its job. `active` is never touched. */
export function syncHousekeepingJobs(db: DatabaseSync, tasks: ReadonlyArray<{ name: string; schedule: string }>): void {
  const names = new Set(tasks.map((task) => housekeepingJobName(task.name)));
  for (const job of listJobs(db, false)) {
    if (job.kind === 'housekeeping' && !names.has(job.name)) db.prepare('DELETE FROM jobs WHERE id = ?').run(job.id);
  }
  for (const task of tasks) {
    const name = housekeepingJobName(task.name);
    db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'housekeeping', ?, ?, 'none', 1)").run(name, task.schedule, SEED_PROMPT);
    db.prepare("UPDATE jobs SET schedule = ? WHERE name = ? AND kind = 'housekeeping'").run(task.schedule, name);
  }
}

/** Names the built-in jobs own; a Leon-created job may not take one. */
export function isReservedJobName(name: string): boolean {
  return name === BLOG_JOB_NAME || name === SELF_AUDIT_WEEKLY_JOB || name === SHADOW_JUDGE_JOB || name.startsWith(HOUSEKEEPING_JOB_PREFIX) || SEED_JOBS.some((seed) => seed.name === name);
}

/**
 * Inserts or reschedules `blog-draft` (kind `blog`) when `schedule` is set; deletes it when unset, so an
 * unset BULLPEN_BLOG_SCHEDULE means there is no blog job at all. Only `kind = 'blog'` rows are touched, never a same-named job of another kind. `active` is never touched otherwise.
 */
export function syncBlogJob(db: DatabaseSync, schedule: string | undefined): void {
  if (schedule === undefined) {
    db.prepare("DELETE FROM jobs WHERE name = ? AND kind = 'blog'").run(BLOG_JOB_NAME);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'blog', ?, ?, 'none', 1)")
    .run(BLOG_JOB_NAME, schedule, SEED_PROMPT);
  db.prepare("UPDATE jobs SET schedule = ? WHERE name = ? AND kind = 'blog'").run(schedule, BLOG_JOB_NAME);
}

export function listJobs(db: DatabaseSync, activeOnly: boolean): Job[] {
  const where = activeOnly ? ' WHERE active = 1' : '';
  return db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs${where} ORDER BY id ASC`).all().map(toJob);
}

/** Active built-in jobs for /readyz?deep=1. Prompt jobs are left out: their names are Kevin's own words. */
export function jobReports(db: DatabaseSync): { name: string; last_fire_at: number | null; last_status: string | null }[] {
  return listJobs(db, true)
    .filter((job) => job.kind !== 'prompt')
    .map((job) => ({
      name: job.name,
      last_fire_at: job.lastFireAt === undefined ? null : Date.parse(job.lastFireAt),
      last_status: job.lastStatus ?? null,
    }));
}

export function insertJob(db: DatabaseSync, job: Omit<Job, 'id' | 'lastFireAt' | 'lastStatus'>): Job {
  const result = db
    .prepare(
      'INSERT INTO jobs (name, kind, schedule, prompt, delivery, active, directive_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(job.name, job.kind, job.schedule, job.prompt, job.delivery, job.active ? 1 : 0, job.directiveId ?? null);
  return { ...job, id: Number(result.lastInsertRowid), lastFireAt: undefined };
}

export function setJobActive(db: DatabaseSync, id: number, active: boolean): void {
  db.prepare('UPDATE jobs SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
}

/** The built-in job of this name (kind-checked, so a same-named job of another kind never matches), or undefined. */
export function findBuiltinJob(db: DatabaseSync, name: string, kind: JobKind): Job | undefined {
  return listJobs(db, false).find((job) => job.name === name && job.kind === kind);
}

/** Records a fire time. `last_fire_at` only moves forward, so a slow older run cannot rewind a newer skipped fire. */
export function markFired(db: DatabaseSync, id: number, fireAt: Date, status: JobRunStatus): void {
  const fireIso = fireAt.toISOString();
  db.prepare(
    `UPDATE jobs SET last_status = ?,
       last_fire_at = CASE WHEN last_fire_at IS NULL OR last_fire_at < ? THEN ? ELSE last_fire_at END
     WHERE id = ?`,
  ).run(status, fireIso, fireIso, id);
}
