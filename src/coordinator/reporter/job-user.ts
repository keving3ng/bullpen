import { readdirSync, readFileSync } from 'node:fs';
import { sleep } from '../../async.js';
import type { CoordUser } from '../../config.js';

const KILL_DEADLINE_MS = 10_000;
const KILL_RECHECK_MS = 20;
const PROCESS_NAME = /^\d+$/;
const DEAD_STATES: ReadonlySet<string> = new Set(['Z', 'X']);
const GONE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ESRCH']);

export function takeJobUser(env: NodeJS.ProcessEnv, log: (message: string) => void): CoordUser | undefined {
  const uid = Number(env['BULLPEN_JOB_UID']);
  const gid = Number(env['BULLPEN_JOB_GID']);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) return undefined;
  if (process.getuid?.() === 0) return { uid, gid };
  log('the reporter is not root, so the command runs as the same user and can read the run token');
  return undefined;
}

export interface ProcessTable {
  listLive(uid: number): number[];
  signal(pid: number, signal: NodeJS.Signals): void;
  now(): number;
}

function isGone(error: unknown): boolean {
  return GONE_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

function ignoreGone<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

function isLiveProcessOf(status: string, uid: number): boolean {
  const state = /^State:\s+(\S)/m.exec(status)?.[1] ?? '';
  const uids = /^Uid:\s+(.+)$/m.exec(status)?.[1]?.split(/\s+/).map(Number) ?? [];
  return !DEAD_STATES.has(state) && uids.includes(uid);
}

export const procTable: ProcessTable = {
  listLive: (uid) =>
    readdirSync('/proc')
      .filter((name) => PROCESS_NAME.test(name))
      .filter((name) => ignoreGone(() => isLiveProcessOf(readFileSync(`/proc/${name}/status`, 'utf8'), uid)) === true)
      .map(Number),
  signal: (pid, signal) => void ignoreGone(() => process.kill(pid, signal)),
  now: () => Date.now(),
};

export async function killUserProcesses(user: CoordUser, table: ProcessTable = procTable): Promise<void> {
  const deadline = table.now() + KILL_DEADLINE_MS;
  for (;;) {
    for (const pid of table.listLive(user.uid)) table.signal(pid, 'SIGSTOP');
    const stopped = table.listLive(user.uid);
    if (stopped.length === 0) return;
    for (const pid of stopped) table.signal(pid, 'SIGKILL');
    if (table.now() >= deadline) throw new Error(`${stopped.length} processes of the job were still running after ${KILL_DEADLINE_MS} ms`);
    await sleep(KILL_RECHECK_MS);
  }
}
