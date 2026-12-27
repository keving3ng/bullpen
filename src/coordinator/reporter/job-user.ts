import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CoordUser } from '../../config.js';

export function takeJobUser(env: NodeJS.ProcessEnv, log: (message: string) => void): CoordUser | undefined {
  const uid = Number(env['BULLPEN_JOB_UID']);
  const gid = Number(env['BULLPEN_JOB_GID']);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) return undefined;
  if (process.getuid?.() === 0) return { uid, gid };
  log('the reporter is not root, so the command runs as the same user and can read the run token');
  return undefined;
}

const KILL_ALL_SCRIPT = "try { process.kill(-1, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }";

export async function killUserProcesses(user: CoordUser): Promise<void> {
  await promisify(execFile)(process.execPath, ['-e', KILL_ALL_SCRIPT], { env: {}, ...user });
}
