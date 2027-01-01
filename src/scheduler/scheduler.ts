import type { DatabaseSync } from 'node:sqlite';
import { getDirective } from '../directives.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import { listJobs, markFired, markStarted, startedSlots } from '../store/jobs.js';
import type { Job, JobKind, JobRunStatus } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import { latestFireAtOrBefore, parseSchedule } from './schedule.js';

export interface JobSkip {
  skipped: string;
}

export type JobRunResult = Exclude<JobRunStatus, 'skipped' | 'interrupted'> | JobSkip;

export type JobRunner = (job: Job, fireAt: Date) => Promise<JobRunResult>;

export interface SchedulerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  runners: Partial<Record<JobKind, JobRunner>>;
  tickMs?: number;
  onInterrupted?: (job: Job, fireAt: Date) => Promise<void>;
  syncAgenda?: (runnable: () => Job[]) => Promise<void>;
  everyTick?: () => Promise<void>;
}

const SCHEDULER_ACTOR = 'scheduler';
const DEFAULT_TICK_MS = 60_000;
const MAX_LATE_MS = 3 * 60 * 60 * 1000;

type SkipReason = 'missed' | 'still_running' | 'no_runner' | 'directive_inactive' | 'bad_schedule';

export class Scheduler {
  private readonly running = new Map<number, Date>();
  private readonly reportedBadSchedules = new Set<number>();
  private readonly tickMs: number;
  private lastTickMs: number | undefined;

  constructor(private readonly deps: SchedulerDeps) {
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
  }

  lastTickAt(): number | undefined {
    return this.lastTickMs;
  }

  async tick(): Promise<void> {
    const now = this.deps.now();
    this.lastTickMs = now.getTime();
    const reports = this.closeInterruptedSlots();
    const started: Promise<JobRunStatus>[] = [];
    for (const job of listJobs(this.deps.db, true)) {
      const fireAt = this.dueFireTime(job, now);
      if (fireAt === undefined) continue;
      const pending = this.handleDue(job, fireAt, now);
      if (pending !== undefined) started.push(pending);
    }
    await Promise.all([...reports, ...started, this.deps.syncAgenda?.(() => this.runnableJobs()), this.deps.everyTick?.()]);
  }

  async run(signal: AbortSignal): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    while (!signal.aborted) {
      const current = this.tick().catch((error: unknown) => this.logTickFailure(error));
      inFlight.add(current);
      void current.finally(() => inFlight.delete(current));
      await this.sleep(signal);
    }
    await Promise.all(inFlight);
  }

  async runNow(name: string): Promise<JobRunStatus> {
    const job = listJobs(this.deps.db, false).find((candidate) => candidate.name === name);
    if (job === undefined) throw new Error(`Unknown job: ${name}`);
    const fireAt = this.deps.now();
    const skipReason = this.skipReason(job);
    if (skipReason !== undefined) {
      this.logSkipped(job, fireAt, skipReason);
      return 'skipped';
    }
    return this.execute(job, fireAt, false);
  }

  private closeInterruptedSlots(): Promise<void>[] {
    return startedSlots(this.deps.db)
      .filter(({ job }) => !this.running.has(job.id))
      .map(({ job, fireAt }) => {
        markFired(this.deps.db, job.id, fireAt, 'interrupted');
        this.logRun(job, 'interrupted');
        return this.reportInterrupted(job, fireAt);
      });
  }

  private async reportInterrupted(job: Job, fireAt: Date): Promise<void> {
    try {
      await this.deps.onInterrupted?.(job, fireAt);
    } catch (error) {
      appendEvent(this.deps.db, this.deps.redactor, {
        actor: SCHEDULER_ACTOR,
        kind: 'error',
        payload: { stage: 'job_interrupted', job: job.name, message: errorMessage(error) },
      });
    }
  }

  private dueFireTime(job: Job, now: Date): Date | undefined {
    let fireAt: Date | undefined;
    try {
      fireAt = latestFireAtOrBefore(parseSchedule(job.schedule), now, this.deps.tz);
    } catch (error) {
      this.recordBadSchedule(job, now, error);
      return undefined;
    }
    if (fireAt === undefined) return undefined;
    if (job.lastFireAt !== undefined && fireAt.getTime() <= Date.parse(job.lastFireAt)) return undefined;
    if (this.running.get(job.id)?.getTime() === fireAt.getTime()) return undefined;
    return fireAt;
  }

  private handleDue(job: Job, fireAt: Date, now: Date): Promise<JobRunStatus> | undefined {
    const skipReason = this.dueSkipReason(job, fireAt, now);
    if (skipReason === undefined) return this.execute(job, fireAt, true);
    if (!this.alreadyReportedInactive(job, skipReason)) this.logSkipped(job, fireAt, skipReason);
    markFired(this.deps.db, job.id, fireAt, 'skipped');
    return undefined;
  }

  private alreadyReportedInactive(job: Job, reason: SkipReason): boolean {
    return reason === 'directive_inactive' && job.lastStatus === 'skipped';
  }

  private dueSkipReason(job: Job, fireAt: Date, now: Date): SkipReason | undefined {
    if (now.getTime() - fireAt.getTime() > MAX_LATE_MS) return 'missed';
    return this.skipReason(job);
  }

  private skipReason(job: Job): SkipReason | undefined {
    if (this.running.has(job.id)) return 'still_running';
    return this.standingSkipReason(job);
  }

  private standingSkipReason(job: Job): SkipReason | undefined {
    if (this.deps.runners[job.kind] === undefined) return 'no_runner';
    if (job.kind === 'prompt' && !this.hasActiveDirective(job)) return 'directive_inactive';
    return undefined;
  }

  private runnableJobs(): Job[] {
    return listJobs(this.deps.db, true).filter((job) => this.standingSkipReason(job) === undefined);
  }

  private hasActiveDirective(job: Job): boolean {
    if (job.directiveId === undefined) return false;
    return getDirective(this.deps.db, job.directiveId)?.active === true;
  }

  private async execute(job: Job, fireAt: Date, recordFire: boolean): Promise<JobRunStatus> {
    if (recordFire) markStarted(this.deps.db, job.id, fireAt);
    this.running.set(job.id, fireAt);
    const result = await this.runGuarded(job, fireAt);
    this.running.delete(job.id);
    const status = typeof result === 'object' ? 'skipped' : result;
    if (recordFire) markFired(this.deps.db, job.id, fireAt, status);
    if (typeof result === 'object') {
      this.logSkipped(job, fireAt, result.skipped);
      return status;
    }
    this.logRun(job, status);
    return status;
  }

  private logRun(job: Job, status: JobRunStatus): void {
    appendEvent(this.deps.db, this.deps.redactor, {
      actor: SCHEDULER_ACTOR,
      kind: 'job_run',
      payload: { job: job.name, status },
    });
  }

  private async runGuarded(job: Job, fireAt: Date): Promise<JobRunResult> {
    const runner = this.deps.runners[job.kind];
    if (runner === undefined) return { skipped: 'no_runner' };
    try {
      return await runner(job, fireAt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(this.deps.db, this.deps.redactor, {
        actor: SCHEDULER_ACTOR,
        kind: 'error',
        payload: { stage: 'job', job: job.name, message },
      });
      return 'error';
    }
  }

  private logSkipped(job: Job, fireAt: Date, reason: string): void {
    appendEvent(this.deps.db, this.deps.redactor, {
      actor: SCHEDULER_ACTOR,
      kind: 'job_skipped',
      payload: { job: job.name, fireAt: fireAt.toISOString(), reason },
    });
  }

  private recordBadSchedule(job: Job, now: Date, error: unknown): void {
    if (this.reportedBadSchedules.has(job.id)) return;
    this.reportedBadSchedules.add(job.id);
    const message = error instanceof Error ? error.message : String(error);
    this.logSkipped(job, now, 'bad_schedule');
    appendEvent(this.deps.db, this.deps.redactor, {
      actor: SCHEDULER_ACTOR,
      kind: 'error',
      payload: { stage: 'job_schedule', job: job.name, message },
    });
  }

  private logTickFailure(error: unknown): void {
    const message = errorMessage(error);
    try {
      appendEvent(this.deps.db, this.deps.redactor, {
        actor: SCHEDULER_ACTOR,
        kind: 'error',
        payload: { stage: 'scheduler_tick', message },
      });
    } catch (writeError) {
      const unwritten = this.deps.redactor.redact(errorMessage(writeError));
      console.error(`bullpen: scheduler tick failed: ${this.deps.redactor.redact(message)} (event not written: ${unwritten})`);
    }
  }

  private sleep(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, this.tickMs);
      signal.addEventListener('abort', done, { once: true });
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
    });
  }
}
