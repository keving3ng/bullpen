import { chmodSync, existsSync, lchownSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

/**
 * The filesystem operations behind coordinator isolation, injected so tests can assert them
 * (chown needs root, so tests record it instead of running it).
 */
export interface FsOps {
  /** mkdir -p; `mode` applies to every directory it creates (existing ones are left alone: chmod them). */
  mkdir(path: string, mode: number): void;
  chmod(path: string, mode: number): void;
  /** Never follows a symlink: a link planted by a coordinator cannot redirect it. */
  chown(path: string, uid: number, gid: number): void;
  /** Creates the file; fails if anything (file or symlink) already exists at the path. */
  writeNewFile(path: string, data: string, mode: number): void;
  /** rm -f (recursive). */
  remove(path: string): void;
  exists(path: string): boolean;
}

const CREATE_EXCLUSIVE = 'wx';

export const realFsOps: FsOps = {
  mkdir: (path, mode) => {
    mkdirSync(path, { recursive: true, mode });
  },
  chmod: (path, mode) => chmodSync(path, mode),
  chown: (path, uid, gid) => lchownSync(path, uid, gid),
  writeNewFile: (path, data, mode) => writeFileSync(path, data, { mode, flag: CREATE_EXCLUSIVE }),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  exists: (path) => existsSync(path),
};
