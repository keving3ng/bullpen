import type { DatabaseSync } from 'node:sqlite';
import { slotUidsFrom } from '../config.js';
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

const CLEAR_SCRIPT = `
const { chmodSync, closeSync, constants, lstatSync, openSync, readdirSync, rmdirSync, unlinkSync } = require('node:fs');
const [owner, ...roots] = process.argv.slice(1);
const uid = Number(owner);
const NOTHING_TO_CLEAR = ['ENOENT', 'ELOOP', 'ENOTDIR'];
const settle = (shown, error, isOwn) => {
  if (NOTHING_TO_CLEAR.includes(error.code) || (error.code === 'EACCES' && !isOwn)) return;
  process.stderr.write(shown + ': ' + error.code + '\\n');
  process.exitCode = 1;
};
const empty = (path, shown) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_DIRECTORY);
  try {
    const held = '/proc/self/fd/' + fd;
    for (const name of readdirSync(held)) clear(held + '/' + name, shown + '/' + name);
  } finally {
    closeSync(fd);
  }
};
const clear = (path, shown) => {
  let isOwn = false;
  try {
    const stats = lstatSync(path);
    isOwn = stats.uid === uid;
    if (!stats.isDirectory()) {
      if (isOwn) unlinkSync(path);
      return;
    }
    if (isOwn) chmodSync(path, (stats.mode & 0o1777) | 0o700);
    empty(path, shown);
    if (isOwn) rmdirSync(path);
  } catch (error) {
    settle(shown, error, isOwn);
  }
};
for (const root of roots) {
  try {
    empty(root, root);
  } catch (error) {
    settle(root, error, false);
  }
}
`;

export function clearOwnTempCommand(uid: number): string[] {
  return [process.execPath, '-e', CLEAR_SCRIPT, String(uid), ...SHARED_TEMP_DIRS];
}
