import type { DatabaseSync } from 'node:sqlite';
import { NETWORK_DOWN, outageOf } from '../outage-retry.js';
import { listRecentRuns } from '../store/runs.js';
import { HOST_FULL_PERCENT, SAMPLE_INTERVAL_MS } from './monitor.js';
import { DEPENDENCIES, samplesBetween } from './samples.js';
import type { Dependency, Sample } from './samples.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
export const BRIEF_WINDOW_MS = DAY_MS;
export const DIGEST_WINDOW_MS = 7 * DAY_MS;
const LOOKBACK_MS = 7 * DAY_MS;
const MAX_GAP_MS = 3 * SAMPLE_INTERVAL_MS;
const FAILURES_FOR_OUTAGE = 2;
const SHARED_START_MS = 5 * MINUTE_MS;
const LATE_FAILURE_MS = 10 * MINUTE_MS;
const RUNS_READ = 1_000;
const OUTAGES_SHOWN = 5;
const SUCCESS_OUTCOME = 'done';
const CLAUDE_DOWN = /\bapi error:? (?:5\d\d|connection)|\boverloaded_error\b|\bapi\.anthropic\.com\b/i;
const MEMORY_STOP = /\bcontainer(?:'s)? memory stayed high\b/i;
const DISK_FULL = /\benospc\b|no space left on device/i;

export type DependencyState = 'healthy' | 'down' | 'unknown';

export interface DependencySummary {
  dependency: Dependency;
  state: DependencyState;
  checks: number;
  failed: number;
  medianMs: number | undefined;
  slowestMs: number | undefined;
  unknownMs: number;
  failedRuns: number;
}

export interface Outage {
  dependency: Dependency;
  startedAt: number;
  startSeen: boolean;
  lastFailedAt: number;
  recoveredAt: number | undefined;
  ongoing: boolean;
}

export interface Incident {
  outages: Outage[];
  openRuns: number;
  failedRuns: number;
}

export interface DependencyHealth {
  from: number;
  to: number;
  dependencies: DependencySummary[];
  incidents: Incident[];
}

export function dependenciesBlamed(reason: string): Dependency[] {
  const service = outageOf(reason);
  const network = NETWORK_DOWN.test(reason);
  const blamed: Array<[Dependency, boolean]> = [
    ['Workbench', /workbench unreachable/i.test(reason) || (network && /\bworkbench\b/i.test(reason))],
    ['vault', service === 'vault'],
    ['Keg', /\bkeg unreachable/i.test(reason) || (network && /\bkeg\b/i.test(reason))],
    ['GitHub', service === 'GitHub'],
    ['Claude', CLAUDE_DOWN.test(reason)],
    ['host memory', MEMORY_STOP.test(reason)],
    ['host disk', DISK_FULL.test(reason)],
  ];
  return blamed.filter(([, hit]) => hit).map(([dependency]) => dependency);
}

interface Streak {
  failures: Sample[];
  startSeen: boolean;
  recoveredAt: number | undefined;
}

function failureStreaks(samples: readonly Sample[]): Streak[] {
  const streaks: Streak[] = [];
  let open: Streak | undefined;
  for (const [index, sample] of samples.entries()) {
    const follows = sample.at - (samples[index - 1]?.at ?? -Infinity) <= MAX_GAP_MS;
    if (!follows) open = undefined;
    if (sample.ok && open !== undefined) open.recoveredAt = sample.at;
    if (sample.ok) {
      open = undefined;
      continue;
    }
    if (open === undefined) streaks.push(open = { failures: [], startSeen: follows, recoveredAt: undefined });
    open.failures.push(sample);
  }
  return streaks;
}

function outagesOf(dependency: Dependency, samples: readonly Sample[], now: number): Outage[] {
  return failureStreaks(samples).flatMap(({ failures, startSeen, recoveredAt }) => {
    const first = failures[0];
    const last = failures.at(-1);
    if (first === undefined || last === undefined || failures.length < FAILURES_FOR_OUTAGE) return [];
    return [{ dependency, startedAt: first.at, startSeen, lastFailedAt: last.at, recoveredAt, ongoing: last === samples.at(-1) && now - last.at <= MAX_GAP_MS }];
  });
}

function endOf(outage: Outage, now: number): number {
  return outage.ongoing ? now : outage.recoveredAt ?? outage.lastFailedAt;
}

function correlate(outages: readonly Outage[], now: number): Outage[][] {
  const groups: Outage[][] = [];
  for (const outage of [...outages].sort((a, b) => a.startedAt - b.startedAt)) {
    const group = groups.find((members) => {
      const first = members[0];
      return first !== undefined && first.startSeen && outage.startSeen
        && outage.startedAt - first.startedAt <= SHARED_START_MS
        && members.every((member) => member.dependency !== outage.dependency)
        && members.some((member) => endOf(member, now) >= outage.startedAt);
    });
    if (group === undefined) groups.push([outage]);
    else group.push(outage);
  }
  return groups;
}

function unknownTime(samples: readonly Sample[], from: number, to: number): number {
  const times = [from, ...samples.map((sample) => sample.at), to];
  let unknown = 0;
  for (const [index, at] of times.slice(1).entries()) {
    const gap = at - (times[index] ?? at);
    if (gap > MAX_GAP_MS) unknown += gap;
  }
  return unknown;
}

function median(sorted: readonly number[]): number | undefined {
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function stateOf(samples: readonly Sample[], outages: readonly Outage[], to: number): DependencyState {
  const last = samples.at(-1);
  if (last === undefined || to - last.at > MAX_GAP_MS) return 'unknown';
  if (last.ok) return 'healthy';
  return outages.some((outage) => outage.ongoing) ? 'down' : 'unknown';
}

interface FailedRun {
  endedAt: number;
  blamed: Dependency[];
}

function failedRunsSince(db: DatabaseSync, from: number, to: number): FailedRun[] {
  return listRecentRuns(db, { limit: RUNS_READ, endedSince: new Date(from).toISOString() })
    .filter((run) => run.outcome !== null && run.outcome !== SUCCESS_OUTCOME)
    .map((run) => ({ endedAt: Date.parse(run.endedAt), blamed: dependenciesBlamed(run.reason ?? '') }))
    .filter((run) => run.blamed.length > 0 && run.endedAt <= to);
}

function runsOpenBetween(db: DatabaseSync, start: number, end: number): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)').get(new Date(end).toISOString(), new Date(start).toISOString());
  return Number(row?.['n'] ?? 0);
}

function incidentOf(db: DatabaseSync, outages: Outage[], failed: readonly FailedRun[], to: number): Incident {
  const start = Math.min(...outages.map((outage) => outage.startedAt));
  const end = Math.max(...outages.map((outage) => endOf(outage, to)));
  const down = (run: FailedRun): boolean => outages.some((outage) => run.blamed.includes(outage.dependency)
    && run.endedAt >= outage.startedAt - SAMPLE_INTERVAL_MS && run.endedAt <= endOf(outage, to) + LATE_FAILURE_MS);
  return { outages, openRuns: runsOpenBetween(db, start, end), failedRuns: failed.filter(down).length };
}

export function dependencyHealth(db: DatabaseSync, now: Date, windowMs: number): DependencyHealth {
  const to = now.getTime();
  const from = to - windowMs;
  const failedRuns = failedRunsSince(db, from, to);
  const outages: Outage[] = [];
  const dependencies = DEPENDENCIES.map((dependency): DependencySummary => {
    const history = samplesBetween(db, dependency, from - LOOKBACK_MS, to);
    const samples = history.filter((sample) => sample.at >= from);
    const found = outagesOf(dependency, history, to);
    outages.push(...found);
    const latencies = samples.flatMap((sample) => (sample.ok && sample.latencyMs !== undefined ? [sample.latencyMs] : [])).sort((a, b) => a - b);
    return {
      dependency,
      state: stateOf(samples, found, to),
      checks: samples.length,
      failed: samples.filter((sample) => !sample.ok).length,
      medianMs: median(latencies),
      slowestMs: latencies.at(-1),
      unknownMs: unknownTime(samples, from, to),
      failedRuns: failedRuns.filter((run) => run.blamed.includes(dependency)).length,
    };
  });
  const incidents = correlate(outages, to)
    .filter((group) => group.some((outage) => endOf(outage, to) >= from))
    .map((group) => incidentOf(db, group, failedRuns, to));
  return { from, to, dependencies, incidents };
}

function span(ms: number): string {
  if (ms >= 2 * DAY_MS) return `${Math.round(ms / DAY_MS)} days`;
  if (ms >= 2 * HOUR_MS) return `${Math.round(ms / HOUR_MS)} h`;
  return `${Math.max(1, Math.round(ms / MINUTE_MS))} min`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function passedShare(summary: DependencySummary): string {
  return `${Math.floor(((summary.checks - summary.failed) / summary.checks) * 1_000) / 10}%`;
}

function isHost(dependency: Dependency): boolean {
  return dependency === 'host memory' || dependency === 'host disk';
}

function summaryLine(summary: DependencySummary): string {
  const failedRuns = summary.failedRuns === 0 ? [] : [`${count(summary.failedRuns, 'run', 'runs')} failed on it`];
  if (summary.checks === 0) return `- ${summary.dependency}: ${['unknown, no checks recorded', ...failedRuns].join('; ')}.`;
  const host = isHost(summary.dependency);
  const state = summary.state === 'unknown' ? 'unknown now' : summary.state === 'healthy' ? 'healthy now' : host ? `at ${HOST_FULL_PERCENT}% or more now` : 'down now';
  const passed = host ? `under ${HOST_FULL_PERCENT}% full in` : 'answered';
  const parts = [
    state,
    `${passed} ${passedShare(summary)} of ${count(summary.checks, 'check', 'checks')}${summary.failed === 0 ? '' : ` (${summary.failed} failed)`}`,
    ...(summary.medianMs === undefined || summary.slowestMs === undefined ? [] : [`usually ${summary.medianMs} ms, slowest ${summary.slowestMs} ms`]),
    ...(summary.unknownMs === 0 ? [] : [`no data for ${span(summary.unknownMs)}`]),
    ...failedRuns,
  ];
  return `- ${summary.dependency}: ${parts.join('; ')}.`;
}

function clock(at: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(at)).replace(',', '');
}

function recovery(outage: Outage): string {
  if (outage.ongoing) return 'still down';
  return outage.recoveredAt === undefined ? 'recovery not seen' : `back after ${span(outage.recoveredAt - outage.startedAt)}`;
}

function incidentLine(incident: Incident, tz: string): string {
  const [first] = incident.outages;
  if (first === undefined) return '';
  const started = `${clock(first.startedAt, tz)}${first.startSeen ? '' : ' or earlier'}`;
  const what = incident.outages.length === 1
    ? `${first.dependency}, ${recovery(first)}`
    : `shared outage, probably one cause: ${incident.outages.map((outage) => `${outage.dependency} (${recovery(outage)})`).join(', ')}`;
  return `- Trouble from ${started}: ${what}. ${count(incident.openRuns, 'run was', 'runs were')} open, ${incident.failedRuns} failed on it.`;
}

export function dependencyLines(health: DependencyHealth, tz: string): string[] {
  const latest = [...health.incidents].reverse();
  const more = latest.length - OUTAGES_SHOWN;
  return [
    `Dependencies, last ${span(health.to - health.from)}:`,
    ...health.dependencies.map(summaryLine),
    ...latest.slice(0, OUTAGES_SHOWN).map((incident) => incidentLine(incident, tz)),
    ...(more > 0 ? [`- and ${more} earlier ${more === 1 ? 'outage' : 'outages'}.`] : []),
  ];
}
