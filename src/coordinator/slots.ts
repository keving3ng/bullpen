import type { DatabaseSync } from 'node:sqlite';
import { slotUidsFrom } from '../config.js';
import type { CoordExec } from './coord-exec.js';
import { AWAITING_DEPLOY_STATUS } from '../store/runs.js';

export function heldSlotUids(db: DatabaseSync): number[] {
  const rows = db.prepare("SELECT slot_uid FROM runs WHERE status IN ('running', ?) AND slot_uid IS NOT NULL").all(AWAITING_DEPLOY_STATUS);
  return rows.map((row) => Number(row['slot_uid']));
}

export function lowestFreeSlotUid(base: number, held: ReadonlySet<number>): number | undefined {
  return slotUidsFrom(base).find((uid) => !held.has(uid));
}

export function slotUidOfRun(db: DatabaseSync, runId: string): number | undefined {
  const uid = db.prepare('SELECT slot_uid FROM runs WHERE id = ?').get(runId)?.['slot_uid'];
  return typeof uid === 'number' ? uid : undefined;
}

const SHARE_SCRIPT = `
const { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync } = require('node:fs');
const [owner, ...areas] = process.argv.slice(1);
const uid = Number(owner);
const NOT_AN_ENTRY_TO_SHARE = ['ENOENT', 'ELOOP', 'ENOTDIR', 'ENXIO'];
const isOwn = (path) => {
  try { return lstatSync(path).uid === uid; } catch (error) { if (error.code === 'EACCES' || error.code === 'ENOENT') return false; throw error; }
};
const share = (path, isDirectory) => {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (isDirectory ? constants.O_DIRECTORY : 0));
    const stats = fstatSync(fd);
    if (stats.uid === uid && stats.isFile()) fchmodSync(fd, (stats.mode & 0o777) | 0o060);
    if (!stats.isDirectory()) return;
    if (stats.uid === uid) fchmodSync(fd, (stats.mode & 0o1777) | 0o2070);
    const held = '/proc/self/fd/' + fd;
    for (const entry of readdirSync(held, { withFileTypes: true })) share(held + '/' + entry.name, entry.isDirectory());
  } catch (error) {
    if (NOT_AN_ENTRY_TO_SHARE.includes(error.code) || (error.code === 'EACCES' && !isOwn(path))) return;
    process.stderr.write(path + ': ' + error.message + '\\n');
    process.exitCode = 1;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
for (const area of areas) share(area, true);
`;

export function shareOwnFilesCommand(dirs: readonly string[], uid: number): string[] {
  return [process.execPath, '-e', SHARE_SCRIPT, String(uid), ...dirs];
}

const SHARED_TEMP_DIRS = ['/tmp', '/var/tmp', '/dev/shm'];
const VANISHED_ENTRY = ': No such file or directory';
const CLEAR_ATTEMPTS = 10;

export function clearSlotTempCommands(uid: number): string[][] {
  const owned = ['find', ...SHARED_TEMP_DIRS, '-ignore_readdir_race', '-mindepth', '1'];
  return [
    [...owned, '-maxdepth', '1', '-user', String(uid), '-exec', 'rm', '-rf', '--', '{}', '+'],
    [...owned, '-user', String(uid), '-delete'],
  ];
}

function onlyEntriesVanished(stderr: string): boolean {
  const lines = stderr.trim().split('\n');
  return lines.every((line) => line.endsWith(VANISHED_ENTRY));
}

export async function clearFailure(exec: CoordExec, command: string[], cwd: string): Promise<string | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await exec(command, cwd);
    if (result.code === 0) return undefined;
    const isRetried = result.spawnError === undefined && onlyEntriesVanished(result.stderr) && attempt < CLEAR_ATTEMPTS;
    if (!isRetried) return result.spawnError ?? (result.stderr.trim() || `exit ${result.code}`);
  }
}
