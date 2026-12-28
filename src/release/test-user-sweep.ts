import { sleep } from '../async.js';
import type { CoordUser } from '../config.js';
import { createCoordExec, KILL_ALL_COORD_PROCESSES } from '../coordinator/coord-exec.js';
import type { CoordExec, CoordExecResult } from '../coordinator/coord-exec.js';
import { listProcesses } from '../coordinator/proc-ops.js';

const NO_SUCH_PROCESS = 'No such process';
export const SWEEP_ATTEMPTS = 5;
const SWEEP_RETRY_MS = 200;

export interface SweepDeps {
  exec: CoordExec;
  processes: () => ReadonlyArray<{ pid: number; uid: number }>;
  ownUid: number | undefined;
}

function killProblem(result: CoordExecResult): string | undefined {
  if (result.spawnError !== undefined) return `kill did not run to its end (${result.spawnError})`;
  const said = result.stderr.split('\n').filter((line) => line.trim() !== '');
  const unexpected = said.filter((line) => !line.includes(NO_SUCH_PROCESS));
  if (unexpected.length > 0) return unexpected.join('; ');
  return result.code !== 0 && said.length === 0 ? `kill exited ${String(result.code)}` : undefined;
}

export async function sweepTestUser(user: CoordUser, deps: SweepDeps = { exec: createCoordExec(user), processes: listProcesses, ownUid: process.getuid?.() }): Promise<void> {
  if (user.uid === 0 || user.uid === deps.ownUid) throw new Error(`the release test user ${String(user.uid)} is Bullpen's own or root, so its processes cannot be swept`);
  let left: number[] = [];
  for (let attempt = 0; attempt < SWEEP_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(SWEEP_RETRY_MS);
    const problem = killProblem(await deps.exec([...KILL_ALL_COORD_PROCESSES], '/'));
    if (problem !== undefined) throw new Error(`could not stop the release test user's processes: ${problem}`);
    left = deps.processes().filter((entry) => entry.uid === user.uid).map((entry) => entry.pid);
    if (left.length === 0) return;
  }
  throw new Error(`the release test user still has processes running: ${left.join(', ')}`);
}
