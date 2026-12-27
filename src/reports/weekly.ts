import type { DatabaseSync } from 'node:sqlite';
import type { CreateDocumentInput, WorkbenchDocumentRef } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { latestFireAtOrBefore, localParts, nextLocalTime, parseSchedule } from '../scheduler/schedule.js';
import type { JobRunner, JobRunResult } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { inTransaction } from '../store/transaction.js';
import type { Pacer } from '../usage/pacer.js';

const REPORT_TIME_ZONE = 'America/Toronto';
const REPORT_WEEK = 'days tue 02:00';
const DEADLINE = { hour: 9, minute: 0 };
const MAX_ATTEMPTS = 3;
const REPORT_PRIORITY = 2;
const REPORT_ACTOR = 'report';
const REPORT_PROJECT = 'bullpen';
const DATE_PART_CHARS = 2;

export interface ReportUsage {
  tokens: number;
}

export interface ReportDraft {
  content: string;
  findings: number;
  commit(docId: string): void;
  followUp(doc: WorkbenchDocumentRef): Promise<void>;
}

export interface WeeklyReport {
  name: string;
  heading: string;
  firstDay: string;
  build(usage: ReportUsage, day: string): Promise<ReportDraft>;
}

export interface ReportRunnerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  pacer: Pick<Pacer, 'admit'>;
  activeRuns: () => number;
  createDocument: (input: CreateDocumentInput) => Promise<WorkbenchDocumentRef>;
}

type ReportStatus = 'started' | 'deferred' | 'failed' | 'ok' | 'late' | 'failed_notice' | 'gave_up';

interface ReportWeek {
  deps: ReportRunnerDeps;
  report: WeeklyReport;
  week: string;
  day: string;
  title: string;
  pastDeadline: boolean;
}

interface ReportRecord {
  status: ReportStatus;
  reason: string | undefined;
}

function dayOf(at: Date): string {
  const { year, month, day } = localParts(at, REPORT_TIME_ZONE);
  return [year, month, day].map((part) => String(part).padStart(DATE_PART_CHARS, '0')).join('-');
}

function reportWeek(deps: ReportRunnerDeps, report: WeeklyReport): ReportWeek | undefined {
  const now = deps.now();
  const week = latestFireAtOrBefore(parseSchedule(REPORT_WEEK), now, REPORT_TIME_ZONE);
  if (week === undefined) return undefined;
  const day = dayOf(week);
  if (day < report.firstDay) return undefined;
  const pastDeadline = now.getTime() >= nextLocalTime(DEADLINE, week, REPORT_TIME_ZONE).getTime();
  return { deps, report, week: week.toISOString(), day, title: `${report.heading} ${day}`, pastDeadline };
}

function recordsOf({ deps, report, week }: ReportWeek): ReportRecord[] {
  return deps.db
    .prepare(
      "SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.reason') AS reason FROM events "
        + "WHERE kind = 'report' AND json_extract(payload, '$.report') = ? AND json_extract(payload, '$.week') = ? ORDER BY id ASC",
    )
    .all(report.name, week)
    .map((row) => ({ status: String(row['status']) as ReportStatus, reason: row['reason'] === null ? undefined : String(row['reason']) }));
}

function record({ deps, report, week }: ReportWeek, status: ReportStatus, extra: Record<string, unknown> = {}): void {
  appendEvent(deps.db, deps.redactor, {
    actor: REPORT_ACTOR,
    kind: 'report',
    payload: { report: report.name, status, week, at: deps.now().toISOString(), ...extra },
  });
}

async function saveNotice(run: ReportWeek, problem: 'late' | 'failed', reason: string): Promise<void> {
  const status = problem === 'late' ? 'late' : 'failed_notice';
  const saved = new Set(recordsOf(run).map((entry) => entry.status));
  if (saved.has(status)) return;
  const title = problem === 'failed' && saved.has('late') ? `${run.title} (failed)` : run.title;
  const outcome = problem === 'late'
    ? 'is late: it was not ready by 09:00 on Tuesday. Bullpen keeps trying.'
    : `failed: all ${MAX_ATTEMPTS} tries were used up, so there is no report this week.`;
  const content = run.deps.redactor.redact(`# ${title}\n\nThe report for Tuesday ${run.day} ${outcome}\n\nWhy: ${reason}\n`);
  const doc = await run.deps.createDocument({ projectId: REPORT_PROJECT, kind: 'proposal', title, content });
  record(run, status, { docId: doc.id });
}

async function giveUp(run: ReportWeek, reason: string): Promise<void> {
  await saveNotice(run, 'failed', reason);
  record(run, 'gave_up', { reason });
}

async function afterFailure(run: ReportWeek, attempts: number, reason: string): Promise<void> {
  if (attempts >= MAX_ATTEMPTS) await giveUp(run, reason);
  else if (run.pastDeadline) await saveNotice(run, 'late', reason);
}

async function publish(run: ReportWeek): Promise<() => Promise<void>> {
  const usage: ReportUsage = { tokens: 0 };
  const draft = await run.report.build(usage, run.day);
  const content = run.deps.redactor.redact(`# ${run.title}\n\n${draft.content}`);
  const doc = await run.deps.createDocument({ projectId: REPORT_PROJECT, kind: 'proposal', title: run.title, content });
  inTransaction(run.deps.db, () => {
    record(run, 'ok', { docId: doc.id, findings: draft.findings, tokens: usage.tokens });
    draft.commit(doc.id);
  });
  return () => draft.followUp(doc);
}

async function attempt(run: ReportWeek, attempts: number): Promise<JobRunResult> {
  record(run, 'started');
  let followUp: () => Promise<void>;
  try {
    followUp = await publish(run);
  } catch (error) {
    record(run, 'failed', { reason: errorMessage(error) });
    await afterFailure(run, attempts + 1, errorMessage(error));
    throw error;
  }
  await followUp();
  return 'ok';
}

async function runReportWeek(run: ReportWeek): Promise<JobRunResult> {
  const records = recordsOf(run);
  if (records.some((entry) => entry.status === 'ok' || entry.status === 'gave_up')) return { skipped: 'already_settled' };
  const attempts = records.filter((entry) => entry.status === 'started').length;
  if (attempts >= MAX_ATTEMPTS) {
    await giveUp(run, records.filter((entry) => entry.status === 'failed').at(-1)?.reason ?? 'a try was cut off before it finished');
    return { skipped: 'attempts_used_up' };
  }
  const decision = await run.deps.pacer.admit({ priority: REPORT_PRIORITY, activeRuns: run.deps.activeRuns(), skipWeeklyPace: run.pastDeadline });
  if (decision.allow) return attempt(run, attempts);
  record(run, 'deferred', { reason: decision.reason });
  if (run.pastDeadline) await saveNotice(run, 'late', `usage limits held it back (${decision.reason})`);
  return { skipped: decision.reason };
}

export function createReportRunner(deps: ReportRunnerDeps, reports: readonly WeeklyReport[]): JobRunner {
  return async (job) => {
    const report = reports.find((candidate) => candidate.name === job.name);
    if (report === undefined) throw new Error(`no report is defined for job ${job.name}`);
    const run = reportWeek(deps, report);
    return run === undefined ? { skipped: 'not_started_yet' } : runReportWeek(run);
  };
}
