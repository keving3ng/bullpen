import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ProcEntry } from './resource-guard.js';

const CLOCK_TICKS_PER_SECOND = 100;
const PROC = '/proc';
const NUMERIC = /^\d+$/;
const STAT_STARTTIME_INDEX = 19;
const STAT_UTIME_INDEX = 11;
const STAT_STIME_INDEX = 12;
const STAT_CUTIME_INDEX = 13;
const STAT_CSTIME_INDEX = 14;
const KIB = 1024;
const STAT_PPID_INDEX = 1;
const STAT_CPU_INDEXES = [STAT_UTIME_INDEX, STAT_STIME_INDEX, STAT_CUTIME_INDEX, STAT_CSTIME_INDEX];
const TICK_MS = 1000 / CLOCK_TICKS_PER_SECOND;
const GONE_CODES: readonly unknown[] = ['ENOENT', 'ESRCH'];

function statusField(status: string, name: string): string | undefined {
  const line = status.split('\n').find((candidate) => candidate.startsWith(`${name}:`));
  return line?.slice(name.length + 1).trim();
}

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

interface CpuStat {
  pid: number;
  parent: number;
  cpuMs: number;
}

function isNotFoundProcess(error: unknown): boolean {
  return error instanceof Error && 'code' in error && GONE_CODES.includes(error.code);
}

function cpuStatOf(pid: number): CpuStat | undefined {
  let text: string;
  try {
    text = readFileSync(`${PROC}/${pid}/stat`, 'latin1');
  } catch (error) {
    if (isNotFoundProcess(error)) return undefined;
    throw error;
  }
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ').map(Number);
  const ticks = STAT_CPU_INDEXES.reduce((sum, at) => sum + (fields[at] ?? 0), 0);
  return { pid, parent: fields[STAT_PPID_INDEX] ?? 0, cpuMs: ticks * TICK_MS };
}

export function treeCpuMs(root: number): number | undefined {
  const stats = readdirSync(PROC).filter((name) => NUMERIC.test(name)).flatMap((name) => cpuStatOf(Number(name)) ?? []);
  const own = stats.find(({ pid }) => pid === root);
  if (own === undefined) return undefined;
  const tree = [own];
  for (const member of tree) tree.push(...stats.filter(({ parent }) => parent === member.pid));
  return tree.reduce((sum, { cpuMs }) => sum + cpuMs, 0);
}

export function readCmdline(pid: number): string {
  return (readOrUndefined(`${PROC}/${pid}/cmdline`) ?? '').replaceAll('\0', ' ').trim();
}

export function writeOomScoreAdj(pid: number, startTicks: number, value: number): void {
  if (startTicksOf(pid) !== startTicks) return;
  try {
    writeFileSync(`${PROC}/${pid}/oom_score_adj`, String(value));
  } catch {}
}
