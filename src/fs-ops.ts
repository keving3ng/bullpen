import {
  closeSync, constants, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmdirSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';

/** What is at a path, without following a final symlink. */
export type PathKind = 'missing' | 'directory' | 'file' | 'symlink' | 'other';

/** One directory entry as lstat sees it. */
export interface DirEntry {
  name: string;
  kind: PathKind;
  bytes: number;
  mtimeMs: number;
}

/**
 * The filesystem operations behind coordinator isolation, injected so tests can assert them
 * (chown needs root, so tests record it instead of running it). Bullpen runs as root and some
 * paths sit in coord-owned directories, so nothing here follows a symlink at the final component.
 */
export interface FsOps {
  /** lstat: a symlink is reported as 'symlink', never as its target. */
  kind(path: string): PathKind;
  /** mkdir -p for root-controlled paths; `mode` applies to every directory it creates. */
  mkdir(path: string, mode: number): void;
  /** Creates exactly one directory; fails if anything (directory, file or symlink) is already there. */
  mkdirNew(path: string, mode: number): void;
  /** fchmod through an O_NOFOLLOW descriptor: throws on a symlink instead of changing its target. */
  chmod(path: string, mode: number): void;
  /** fchown through an O_NOFOLLOW descriptor: throws on a symlink instead of changing its target. */
  chown(path: string, uid: number, gid: number): void;
  /** Creates the file (O_EXCL); fails if anything (file or symlink) already exists at the path. */
  writeNewFile(path: string, data: string, mode: number): void;
  /** Removes one non-directory entry (a symlink itself, never its target). Throws, e.g. ENOENT or EISDIR. */
  unlink(path: string): void;
  /** Removes one empty directory; throws on a non-empty dir, a symlink or a missing path. Never recursive. */
  rmdir(path: string): void;
  /** readdir + lstat of a root-owned directory: symlinks are reported, never followed. */
  listDir(path: string): DirEntry[];
  /** Reads at most `maxBytes` through an O_NOFOLLOW descriptor: throws on a symlink. */
  readFile(path: string, maxBytes: number): string;
  /** Creates or truncates a file through an O_NOFOLLOW descriptor (throws on a symlink), then sets `mode`. */
  writeFile(path: string, data: string, mode: number): void;
}

const CREATE_EXCLUSIVE = 'wx';
/** O_NONBLOCK so a planted FIFO cannot hang the open. */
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

/** An entry removed between readdir and lstat is skipped. */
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
