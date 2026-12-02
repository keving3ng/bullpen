import { closeSync, constants, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';

/** What is at a path, without following a final symlink. */
export type PathKind = 'missing' | 'directory' | 'file' | 'symlink' | 'other';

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
}

const CREATE_EXCLUSIVE = 'wx';
/** O_NONBLOCK so a planted FIFO cannot hang the open. */
const OPEN_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function kindOf(path: string): PathKind {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

function withNoFollowFd(path: string, action: (fd: number) => void): void {
  const fd = openSync(path, OPEN_NO_FOLLOW);
  try {
    action(fd);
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
};
