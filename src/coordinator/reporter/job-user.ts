import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { sleep } from '../../async.js';
import type { CoordUser } from '../../config.js';

const KILL_DEADLINE_MS = 10_000;
const KILL_HELPER_MS = 2_000;
const KILL_RECHECK_MS = 20;
const CLEAN_SCANS_NEEDED = 3;
const PROCESS_NAME = /^\d+$/;
const DEAD_STATES: ReadonlySet<string> = new Set(['Z', 'X']);
const GONE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ESRCH']);
const KILL_ALL_SCRIPT = "try { process.kill(-1, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }";

export function takeJobUser(env: NodeJS.ProcessEnv, log: (message: string) => void): CoordUser | undefined {
  const uid = Number(env['BULLPEN_JOB_UID']);
  const gid = Number(env['BULLPEN_JOB_GID']);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) return undefined;
  if (process.getuid?.() === 0) return { uid, gid };
  log('the reporter is not root, so the command runs as the same user and can read the run token');
  return undefined;
}

export interface Scan {
  live: number;
  vanished: boolean;
}

export interface ProcessTable {
  killAll(user: CoordUser): Promise<void>;
  scan(uid: number): Scan;
  now(): number;
}

export function isLiveProcessOf(status: string, uid: number): boolean {
  const state = /^State:\s+(\S)/m.exec(status)?.[1] ?? '';
  const threads = Number(/^Threads:\s+(\d+)/m.exec(status)?.[1] ?? 0);
  const uids = /^Uid:\s+(.+)$/m.exec(status)?.[1]?.split(/\s+/).map(Number) ?? [];
  const exited = DEAD_STATES.has(state) && threads <= 1;
  return !exited && uids.includes(uid);
}

function readStatus(pid: string): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch (error) {
    if (GONE_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

export const procTable: ProcessTable = {
  killAll: async (user) => {
    if (user.uid === process.getuid?.()) throw new Error('refusing to kill every process of the reporter itself');
    await promisify(execFile)(process.execPath, ['-e', KILL_ALL_SCRIPT], { env: {}, ...user, timeout: KILL_HELPER_MS, killSignal: 'SIGKILL' });
  },
  scan: (uid) => {
    const statuses = readdirSync('/proc').filter((name) => PROCESS_NAME.test(name)).map(readStatus);
    return {
      live: statuses.filter((status) => status !== undefined && isLiveProcessOf(status, uid)).length,
      vanished: statuses.includes(undefined),
    };
  },
  now: () => Date.now(),
};

export async function killUserProcesses(user: CoordUser, table: ProcessTable = procTable): Promise<void> {
  const deadline = table.now() + KILL_DEADLINE_MS;
  let helperFailure: unknown;
  let clean = 0;
  while (clean < CLEAN_SCANS_NEEDED) {
    if (table.now() >= deadline) throw new Error('the processes of the job were not confirmed killed', { cause: helperFailure });
    if (clean === 0) await table.killAll(user).catch((error: unknown) => (helperFailure = error));
    const { live, vanished } = table.scan(user.uid);
    clean = live === 0 && !vanished ? clean + 1 : 0;
    await sleep(KILL_RECHECK_MS);
  }
}
