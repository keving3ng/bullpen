import { readdirSync, readFileSync } from 'node:fs';
import { everyUntilAborted } from '../async.js';

const PROC_DIR = '/proc';
const PID = /^\d+$/;
const TICK_MS = 10;
const SAMPLE_EVERY_MS = 2000;
const GONE_CODES: readonly unknown[] = ['ENOENT', 'ESRCH'];
const PARENT_FIELD = 1;
const CPU_FIELDS = [11, 12, 13, 14];

interface ProcessStat {
  pid: number;
  parent: number;
  cpuMs: number;
}

function isNotFoundProcess(error: unknown): boolean {
  return error instanceof Error && 'code' in error && GONE_CODES.includes(error.code);
}

function statOf(pid: number): ProcessStat | undefined {
  let text: string;
  try {
    text = readFileSync(`${PROC_DIR}/${pid}/stat`, 'latin1');
  } catch (error) {
    if (isNotFoundProcess(error)) return undefined;
    throw error;
  }
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ').map(Number);
  const ticks = CPU_FIELDS.reduce((sum, at) => sum + (fields[at] ?? 0), 0);
  return { pid, parent: fields[PARENT_FIELD] ?? 0, cpuMs: ticks * TICK_MS };
}

export function treeCpuMs(root: number): number | undefined {
  const stats = readdirSync(PROC_DIR).filter((name) => PID.test(name)).flatMap((name) => statOf(Number(name)) ?? []);
  const own = stats.find(({ pid }) => pid === root);
  if (own === undefined) return undefined;
  const tree = [own];
  for (const member of tree) tree.push(...stats.filter(({ parent }) => parent === member.pid));
  return tree.reduce((sum, { cpuMs }) => sum + cpuMs, 0);
}

export interface ProcessCpu {
  watch: (pid: number) => void;
  spentMs: () => number | undefined;
}

export function processCpu(sampleEveryMs = SAMPLE_EVERY_MS): ProcessCpu {
  const ended = new AbortController();
  let highest: number | undefined;
  const sample = (pid: number): void => {
    try {
      const spent = treeCpuMs(pid);
      if (spent !== undefined) highest = Math.max(highest ?? 0, spent);
    } catch (error) {
      highest = undefined;
      ended.abort(error);
    }
  };
  return {
    watch: (pid) => everyUntilAborted(sampleEveryMs, ended.signal, () => sample(pid)),
    spentMs: () => {
      ended.abort();
      return highest;
    },
  };
}
