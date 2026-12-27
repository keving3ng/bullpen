import type { CoordUser } from '../../config.js';

export function takeJobUser(env: NodeJS.ProcessEnv, log: (message: string) => void): CoordUser | undefined {
  const uid = Number(env['BULLPEN_JOB_UID']);
  const gid = Number(env['BULLPEN_JOB_GID']);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) return undefined;
  if (process.getuid?.() === 0) return { uid, gid };
  log('the reporter is not root, so the command runs as the same user and can read the run token');
  return undefined;
}
