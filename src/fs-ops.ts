import {
  closeSync, constants, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmdirSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';

export type PathKind = 'missing' | 'directory' | 'file' | 'symlink' | 'other';

export interface DirEntry {
  name: string;
  kind: PathKind;
  bytes: number;
  mtimeMs: number;
}

export interface FsOps {
  kind(path: string): PathKind;
  mkdir(path: string, mode: number): void;
  mkdirNew(path: string, mode: number): void;
  chmod(path: string, mode: number): void;
  chown(path: string, uid: number, gid: number): void;
  writeNewFile(path: string, data: string, mode: number): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  listDir(path: string): DirEntry[];
  readFile(path: string, maxBytes: number): string;
  writeFile(path: string, data: string, mode: number): void;
}

const CREATE_EXCLUSIVE = 'wx';
const OPEN_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OPEN_WRITE_NO_FOLLOW = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function lstatOrMissing(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function kindOfStats(stats: Stats | undefined): PathKind {
  if (stats === undefined) return 'missing';
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

function kindOf(path: string): PathKind {
  return kindOfStats(lstatOrMissing(path));
}

function withNoFollowFd(path: string, action: (fd: number) => void): void {
  const fd = openSync(path, OPEN_NO_FOLLOW);
  try {
    action(fd);
  } finally {
    closeSync(fd);
  }
}

function listDirEntries(path: string): DirEntry[] {
  const entries: DirEntry[] = [];
  for (const name of readdirSync(path)) {
    const stats = lstatOrMissing(join(path, name));
    if (stats === undefined) continue;
    entries.push({ name, kind: kindOfStats(stats), bytes: stats.size, mtimeMs: stats.mtimeMs });
  }
  return entries;
}

function readNoFollow(path: string, maxBytes: number): string {
  const buffer = Buffer.alloc(maxBytes);
  let length = 0;
  withNoFollowFd(path, (fd) => {
    length = readSync(fd, buffer, 0, maxBytes, 0);
  });
  return buffer.subarray(0, length).toString('utf8');
}

function writeNoFollow(path: string, data: string, mode: number): void {
  const fd = openSync(path, OPEN_WRITE_NO_FOLLOW, mode);
  try {
    writeSync(fd, data);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

export const realFsOps: FsOps = {
  kind: kindOf,
  mkdir: (path, mode) => {
    mkdirSync(path, { recursive: true, mode });
  },
  mkdirNew: (path, mode) => mkdirSync(path, { mode }),
  chmod: (path, mode) => withNoFollowFd(path, (fd) => fchmodSync(fd, mode)),
  chown: (path, uid, gid) => withNoFollowFd(path, (fd) => fchownSync(fd, uid, gid)),
  writeNewFile: (path, data, mode) => writeFileSync(path, data, { mode, flag: CREATE_EXCLUSIVE }),
  unlink: (path) => unlinkSync(path),
  rmdir: (path) => rmdirSync(path),
  listDir: listDirEntries,
  readFile: readNoFollow,
  writeFile: writeNoFollow,
};
