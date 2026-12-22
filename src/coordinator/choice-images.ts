import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

/**
 * BULLPEN-122: the screenshots a coordinator named for Kevin's design choice, read by Bullpen from the run's own
 * worktree only. Each path must be relative and stay inside the worktree, after every symlink is resolved (checked
 * again on the open file, so a link swapped in between cannot point elsewhere); the file must be a regular PNG or JPEG
 * (by its first bytes) of at most MAX_CHOICE_IMAGE_BYTES. Bytes are held in memory only. Throws a plain reason.
 */

export const MAX_CHOICE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff]);

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/** Linux: the opened file's real path (from /proc) must be inside. macOS has no /proc, so the path must still resolve to the same file that was opened. */
function openedInside(root: string, name: string, resolved: string, fd: number, stat: Stats): boolean {
  if (process.platform !== 'darwin') return inside(root, readlinkSync(`/proc/self/fd/${fd}`));
  const again = realpathSync(join(root, name));
  return again === resolved && statSync(again).dev === stat.dev && statSync(again).ino === stat.ino;
}

function isImage(bytes: Buffer): boolean {
  return bytes.subarray(0, PNG_HEAD.length).equals(PNG_HEAD) || bytes.subarray(0, JPEG_HEAD.length).equals(JPEG_HEAD);
}

function readAll(fd: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let total = 0;
  for (let read = -1; read !== 0 && total < size; total += read) read = readSync(fd, bytes, total, size - total, null);
  return bytes.subarray(0, total);
}

function readOne(root: string, name: string): Buffer {
  const shown = JSON.stringify(name.slice(0, 120));
  if (isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error(`${shown} is not a path inside the worktree`);
  let fd: number | undefined;
  try {
    const resolved = realpathSync(join(root, name));
    if (!inside(root, resolved)) throw new Error(`${shown} leads outside the worktree`);
    fd = openSync(resolved, READ_SAFELY);
    const stat = fstatSync(fd);
    if (!openedInside(root, name, resolved, fd, stat)) throw new Error(`${shown} leads outside the worktree`);
    if (!stat.isFile()) throw new Error(`${shown} is not a regular file`);
    // A hard link can name a file outside the worktree under a path inside it.
    if (stat.nlink !== 1) throw new Error(`${shown} has other links, so it may live outside the worktree`);
    if (stat.size > MAX_CHOICE_IMAGE_BYTES) throw new Error(`${shown} is over ${MAX_CHOICE_IMAGE_BYTES / 1024 / 1024} MB`);
    const image = readAll(fd, stat.size);
    if (!isImage(image)) throw new Error(`${shown} is not a PNG or JPEG`);
    return image;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(shown)) throw error;
    throw new Error(`${shown} could not be read`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readChoiceImages(worktreeDir: string, names: readonly string[]): Uint8Array[] {
  const root = realpathSync(worktreeDir);
  const images = names.map((name) => readOne(root, name));
  if (images.reduce((sum, image) => sum + image.length, 0) > MAX_TOTAL_BYTES) throw new Error('the screenshots are too large together');
  return images;
}
