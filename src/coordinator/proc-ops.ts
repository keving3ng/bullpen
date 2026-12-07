import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ProcEntry } from './resource-guard.js';

/**
 * BULLPEN-70: the synchronous /proc reads behind the resource guard. Run only inside the proc worker thread
 * (proc-worker.ts), never on Bullpen's main thread.
 */

/** Linux USER_HZ: /proc start times are in these ticks (100 on every architecture Bullpen runs on). */
const CLOCK_TICKS_PER_SECOND = 100;
const PROC = '/proc';
const NUMERIC = /^\d+$/;
/** Fields of /proc/<pid>/stat after the `(comm)` field: index 19 is starttime (field 22 overall). */
const STAT_STARTTIME_INDEX = 19;
/** utime, stime, cutime, cstime (fields 14-17 overall): CPU used, for the self-check's progress test (BULLPEN-73). */
const STAT_UTIME_INDEX = 11;
const STAT_STIME_INDEX = 12;
const STAT_CUTIME_INDEX = 13;
const STAT_CSTIME_INDEX = 14;
const KIB = 1024;

function statusField(status: string, name: string): string | undefined {
  const line = status.split('\n').find((candidate) => candidate.startsWith(`${name}:`));
  return line?.slice(name.length + 1).trim();
}

/** One process, or undefined when it is gone or unreadable (a kernel thread has no VmRSS: 0). */
export function parseProcEntry(pid: number, status: string, stat: string, uptimeSeconds: number): ProcEntry | undefined {
  const comm = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
  const ppid = Number(statusField(status, 'PPid'));
  const uid = Number(statusField(status, 'Uid')?.split(/\s+/)[0]);
  const rssKiB = Number(statusField(status, 'VmRSS')?.split(/\s+/)[0] ?? '0');
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTicks = Number(after[STAT_STARTTIME_INDEX]);
  if (![ppid, uid, rssKiB, startTicks].every(Number.isFinite)) return undefined;
  const ageMs = Math.max(0, Math.round((uptimeSeconds - startTicks / CLOCK_TICKS_PER_SECOND) * 1000));
  const tick = (index: number): number => {
    const value = Number(after[index]);
    return Number.isFinite(value) ? value : 0;
  };
  return {
    pid, ppid, uid, comm, rssBytes: rssKiB * KIB, startTicks, ageMs,
    cpuTicks: tick(STAT_UTIME_INDEX) + tick(STAT_STIME_INDEX),
    childCpuTicks: tick(STAT_CUTIME_INDEX) + tick(STAT_CSTIME_INDEX),
  };
}

function readOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function startTicksOf(pid: number): number | undefined {
  const stat = readOrUndefined(`${PROC}/${pid}/stat`);
  if (stat === undefined) return undefined;
  const value = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[STAT_STARTTIME_INDEX]);
  return Number.isFinite(value) ? value : undefined;
}

/** Every process: status and stat only (neither takes the process's mmap lock). */
export function listProcesses(): ProcEntry[] {
  const uptime = Number(readFileSync(`${PROC}/uptime`, 'utf8').split(' ')[0]);
  const entries: ProcEntry[] = [];
  for (const name of readdirSync(PROC)) {
    if (!NUMERIC.test(name)) continue;
    const status = readOrUndefined(`${PROC}/${name}/status`);
    const stat = readOrUndefined(`${PROC}/${name}/stat`);
    if (status === undefined || stat === undefined) continue;
    const entry = parseProcEntry(Number(name), status, stat, uptime);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

/** The command line, NUL separators as spaces; '' when unreadable. Takes the process's mmap lock (bounded by the caller). */
export function readCmdline(pid: number): string {
  return (readOrUndefined(`${PROC}/${pid}/cmdline`) ?? '').replaceAll('\0', ' ').trim();
}

/** Writes oom_score_adj only if the pid still has `startTicks` (best effort: gone or not permitted is ignored). */
export function writeOomScoreAdj(pid: number, startTicks: number, value: number): void {
  if (startTicksOf(pid) !== startTicks) return;
  try {
    writeFileSync(`${PROC}/${pid}/oom_score_adj`, String(value));
  } catch {
    // Gone, or not permitted (unprivileged local dev).
  }
}
