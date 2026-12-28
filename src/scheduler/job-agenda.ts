import { WorkbenchError } from '../clients/workbench.js';
import type { FollowUp, WorkbenchFollowUps } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import type { Job } from '../store/jobs.js';
import { localParts, nextFireAfter, parseSchedule, ScheduleError } from './schedule.js';
import type { Schedule } from './schedule.js';

export interface JobAgendaDeps {
  tz: string;
  now: () => Date;
  projectId: string;
  followUps: WorkbenchFollowUps;
  onError: (message: string) => void;
}

const KEY_PREFIX = 'bullpen-job:';
const REFUSALS: ReadonlySet<number> = new Set([400, 413, 422]);

const twoDigits = (value: number): string => String(value).padStart(2, '0');

function scheduleOf(job: Job): Schedule | undefined {
  try {
    return parseSchedule(job.schedule);
  } catch (error) {
    if (error instanceof ScheduleError) return undefined;
    throw error;
  }
}

function followUpOf(job: Job, deps: JobAgendaDeps, now: Date): FollowUp | undefined {
  const schedule = scheduleOf(job);
  const next = schedule === undefined ? undefined : nextFireAfter(schedule, now, deps.tz);
  if (schedule === undefined || next === undefined) return undefined;
  const { year, month, day, hour, minute } = localParts(next, deps.tz);
  const time = schedule.kind === 'every' ? `every ${schedule.minutes} minutes` : `${twoDigits(hour)}:${twoDigits(minute)}`;
  return {
    key: `${KEY_PREFIX}${job.name}`,
    projectId: deps.projectId,
    title: `Bullpen job: ${job.name}, ${time}`,
    due: `${year}-${twoDigits(month)}-${twoDigits(day)}`,
    source: `Bullpen scheduled jobs (times in ${deps.tz})`,
  };
}

function wantedFollowUps(deps: JobAgendaDeps, jobs: readonly Job[]): Map<string, FollowUp> {
  const now = deps.now();
  const wanted = new Map<string, FollowUp>();
  for (const job of jobs) {
    const followUp = followUpOf(job, deps, now);
    if (followUp !== undefined) wanted.set(followUp.key, followUp);
  }
  return wanted;
}

export function createJobAgenda(deps: JobAgendaDeps): (runnable: () => Job[]) => Promise<void> {
  let sent: Map<string, string> | undefined;
  let running = false;
  let lastError: string | undefined;

  const tell = (message: string): void => {
    if (message === lastError) return;
    lastError = message;
    deps.onError(message);
  };

  const readSent = async (): Promise<Map<string, string>> => {
    const keys = await deps.followUps.openKeys();
    return new Map(keys.filter((key) => key.startsWith(KEY_PREFIX)).map((key) => [key, '']));
  };

  const postUnlessRefused = async (key: string, post: () => Promise<void>): Promise<void> => {
    try {
      await post();
    } catch (error) {
      if (!(error instanceof WorkbenchError) || !REFUSALS.has(error.status)) throw error;
      tell(`agenda entry ${key} refused by Workbench: ${errorMessage(error)}`);
    }
  };

  const sendChanges = async (runnable: () => Job[]): Promise<void> => {
    sent ??= await readSent();
    const wanted = wantedFollowUps(deps, runnable());
    for (const key of [...sent.keys()].filter((candidate) => !wanted.has(candidate))) {
      await postUnlessRefused(key, () => deps.followUps.complete(key));
      sent.delete(key);
    }
    for (const [key, followUp] of wanted) {
      const content = JSON.stringify(followUp);
      if (sent.get(key) === content) continue;
      await postUnlessRefused(key, () => deps.followUps.save(followUp));
      sent.set(key, content);
    }
  };

  return async (runnable) => {
    if (running) return;
    running = true;
    try {
      await sendChanges(runnable);
      lastError = undefined;
    } catch (error) {
      sent = undefined;
      tell(`job agenda not sent: ${errorMessage(error)}`);
    } finally {
      running = false;
    }
  };
}
