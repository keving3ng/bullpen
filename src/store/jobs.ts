import type { DatabaseSync } from 'node:sqlite';
import { primaryAuditSchedule, SELF_AUDIT_JOB, SELF_AUDIT_WEEKLY_JOB, WEEKLY_AUDIT_SCHEDULE } from '../audit/phase.js';
import type { FactoryPhase } from '../audit/phase.js';
import { SHADOW_JUDGE_JOB, SHADOW_JUDGE_SCHEDULE } from '../shadow/settings.js';

export type JobKind =
  | 'heartbeat' | 'brief' | 'digest' | 'overnight_kickoff' | 'rotation' | 'prompt' | 'audit' | 'blog' | 'triage' | 'shadow_judge'
  | 'boardroom_asks' | 'housekeeping' | 'chatgpt' | 'report';
export type JobDelivery = 'telegram' | 'none';
export type JobRunStatus = 'ok' | 'skipped' | 'error' | 'interrupted';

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
  lastStatus?: JobRunStatus | undefined;
}

interface SeedJob {
  name: string;
  kind: JobKind;
  schedule: string;
  delivery: JobDelivery;
}

const HEARTBEAT_JOB_NAME = 'heartbeat';
export const ROTATION_JOB_NAME = 'secret-rotation';
export const TRIAGE_JOB_NAME = 'backlog-triage';
export const BOARDROOM_ASKS_JOB_NAME = 'boardroom-asks';
const BOARDROOM_ASKS_SCHEDULE = 'every 5m';
export const PATTERNS_REPORT_JOB_NAME = 'weekly-patterns-report';
export const TOKEN_REPORT_JOB_NAME = 'weekly-token-report';
export const COMPLEXITY_REPORT_JOB_NAME = 'weekly-complexity-report';
const REPORT_SCHEDULE = 'every 60m';
const SELF_AUDIT_RETRY_JOB = 'self-audit-retry';
const SEED_JOBS: SeedJob[] = [
  { name: HEARTBEAT_JOB_NAME, kind: 'heartbeat', schedule: '', delivery: 'none' },
  { name: 'morning-brief', kind: 'brief', schedule: 'days mon,tue,wed,thu,fri,sat 08:00', delivery: 'telegram' },
  { name: 'weekly-digest', kind: 'digest', schedule: 'days sun 08:00', delivery: 'telegram' },
  { name: 'overnight-kickoff', kind: 'overnight_kickoff', schedule: 'daily 23:00', delivery: 'none' },
  { name: ROTATION_JOB_NAME, kind: 'rotation', schedule: 'daily 03:30', delivery: 'none' },
  { name: SELF_AUDIT_JOB, kind: 'audit', schedule: WEEKLY_AUDIT_SCHEDULE, delivery: 'none' },
  { name: SELF_AUDIT_RETRY_JOB, kind: 'audit', schedule: 'days sun,mon 01:00', delivery: 'none' },
  { name: TRIAGE_JOB_NAME, kind: 'triage', schedule: 'every 30m', delivery: 'none' },
  { name: BOARDROOM_ASKS_JOB_NAME, kind: 'boardroom_asks', schedule: BOARDROOM_ASKS_SCHEDULE, delivery: 'none' },
  { name: PATTERNS_REPORT_JOB_NAME, kind: 'report', schedule: REPORT_SCHEDULE, delivery: 'none' },
  { name: TOKEN_REPORT_JOB_NAME, kind: 'report', schedule: REPORT_SCHEDULE, delivery: 'none' },
  { name: COMPLEXITY_REPORT_JOB_NAME, kind: 'report', schedule: REPORT_SCHEDULE, delivery: 'none' },
];
const SEED_PROMPT = '';

const JOB_COLUMNS = 'id, name, kind, schedule, prompt, delivery, active, directive_id, last_fire_at, last_status';

function toRunStatus(value: unknown): JobRunStatus | undefined {
  return value === 'ok' || value === 'skipped' || value === 'error' || value === 'interrupted' ? value : undefined;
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

export function seedBuiltinJobs(db: DatabaseSync, heartbeatMinutes: number): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, ?, ?, ?, ?, 1)',
  );
  for (const seed of SEED_JOBS) {
    const schedule = seed.name === HEARTBEAT_JOB_NAME ? `every ${heartbeatMinutes}m` : seed.schedule;
    insert.run(seed.name, seed.kind, schedule, SEED_PROMPT, seed.delivery);
  }
  db.prepare('UPDATE jobs SET schedule = ? WHERE name = ?').run(`every ${heartbeatMinutes}m`, HEARTBEAT_JOB_NAME);
  db.prepare('UPDATE jobs SET schedule = ? WHERE name = ?').run(BOARDROOM_ASKS_SCHEDULE, BOARDROOM_ASKS_JOB_NAME);
}

export const BLOG_JOB_NAME = 'blog-draft';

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

export function retireSelfAuditOnceReplaced(db: DatabaseSync): void {
  const replaced = db
    .prepare("SELECT 1 FROM events WHERE kind = 'report' AND json_extract(payload, '$.report') = ? AND json_extract(payload, '$.status') = 'ok' LIMIT 1")
    .get(PATTERNS_REPORT_JOB_NAME);
  if (replaced === undefined) return;
  db.prepare("UPDATE jobs SET active = 0 WHERE kind = 'audit' AND name IN (?, ?, ?)").run(SELF_AUDIT_JOB, SELF_AUDIT_RETRY_JOB, SELF_AUDIT_WEEKLY_JOB);
}

export function syncShadowJudgeJob(db: DatabaseSync, shadowOn: boolean): void {
  if (!shadowOn) {
    db.prepare("DELETE FROM jobs WHERE name = ? AND kind = 'shadow_judge'").run(SHADOW_JUDGE_JOB);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'shadow_judge', ?, ?, 'none', 1)")
    .run(SHADOW_JUDGE_JOB, SHADOW_JUDGE_SCHEDULE, SEED_PROMPT);
}

const CHATGPT_JOB_NAME = 'chatgpt-leftover';
const CHATGPT_SCHEDULE = 'every 30m';

export function syncChatgptJob(db: DatabaseSync, configured: boolean): void {
  if (!configured) {
    db.prepare("DELETE FROM jobs WHERE name = ? AND kind = 'chatgpt'").run(CHATGPT_JOB_NAME);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO jobs (name, kind, schedule, prompt, delivery, active) VALUES (?, 'chatgpt', ?, ?, 'none', 1)")
    .run(CHATGPT_JOB_NAME, CHATGPT_SCHEDULE, SEED_PROMPT);
}

const HOUSEKEEPING_JOB_PREFIX = 'housekeeping-';

export function housekeepingJobName(task: string): string {
  return `${HOUSEKEEPING_JOB_PREFIX}${task}`;
}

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

export function isReservedJobName(name: string): boolean {
  return name === BLOG_JOB_NAME || name === CHATGPT_JOB_NAME || name === SELF_AUDIT_WEEKLY_JOB || name === SHADOW_JUDGE_JOB || name.startsWith(HOUSEKEEPING_JOB_PREFIX) || SEED_JOBS.some((seed) => seed.name === name);
}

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

export function findBuiltinJob(db: DatabaseSync, name: string, kind: JobKind): Job | undefined {
  return listJobs(db, false).find((job) => job.name === name && job.kind === kind);
}

export interface StartedSlot {
  job: Job;
  fireAt: Date;
}

export function markStarted(db: DatabaseSync, id: number, fireAt: Date): void {
  db.prepare('UPDATE jobs SET started_fire_at = ? WHERE id = ?').run(fireAt.toISOString(), id);
}

export function startedSlots(db: DatabaseSync): StartedSlot[] {
  return db
    .prepare(`SELECT ${JOB_COLUMNS}, started_fire_at FROM jobs WHERE started_fire_at IS NOT NULL ORDER BY id ASC`)
    .all()
    .map((row) => ({ job: toJob(row), fireAt: new Date(String(row['started_fire_at'])) }));
}

export function markFired(db: DatabaseSync, id: number, fireAt: Date, status: JobRunStatus): void {
  const fireIso = fireAt.toISOString();
  db.prepare(
    `UPDATE jobs SET last_status = ?,
       started_fire_at = NULLIF(started_fire_at, ?),
       last_fire_at = CASE WHEN last_fire_at IS NULL OR last_fire_at < ? THEN ? ELSE last_fire_at END
     WHERE id = ?`,
  ).run(status, fireIso, fireIso, fireIso, id);
}
