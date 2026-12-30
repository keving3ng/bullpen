import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { copyCoordFile } from '../coordinator/guarded-push.js';

const SKIPPED_DIRS: readonly string[] = ['node_modules', '.git'];
const OWNER_EXECUTES = 0o100;
const PROGRAM_MODE = 0o755;
const FILE_MODE = 0o644;

function statsOf(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

function copyMissing(from: string, to: string): void {
  const source = statsOf(from);
  if (source === undefined) return;
  const target = statsOf(to);
  if (source.isDirectory()) {
    if (target !== undefined && !target.isDirectory()) throw new Error(`the build replaced a file of the reviewed commit: ${from}`);
    if (target === undefined) mkdirSync(to);
    for (const name of readdirSync(from).filter((entry) => !SKIPPED_DIRS.includes(entry.toLowerCase()))) copyMissing(join(from, name), join(to, name));
    return;
  }
  if (source.isSymbolicLink() && target?.isSymbolicLink() === true) return;
  if (!source.isFile() || source.nlink > 1) throw new Error(`the build output ${from} is not a plain file`);
  if (target !== undefined) {
    if (!target.isFile() || source.size !== target.size || !readFileSync(from).equals(readFileSync(to))) throw new Error(`the build changed a file of the reviewed commit: ${from}`);
    return;
  }
  copyCoordFile(from, to);
  chmodSync(to, (source.mode & OWNER_EXECUTES) === 0 ? FILE_MODE : PROGRAM_MODE);
}

function copyEntry(built: string, pristine: string, entry: string): void {
  const parts = entry.split('/').filter((part) => part !== '' && part !== '.');
  if (entry.startsWith('/') || parts.includes('..')) throw new Error(`keg.json includes a path outside the project: ${entry}`);
  if (parts.some((part) => part.toLowerCase() === '.git')) throw new Error(`keg.json includes git's own files: ${entry}`);
  let from = built;
  let to = pristine;
  for (const part of parts.slice(0, -1)) {
    from = join(from, part);
    to = join(to, part);
    const source = statsOf(from);
    if (source === undefined) return;
    if (!source.isDirectory()) throw new Error(`the build output ${from} is not a plain directory`);
    const target = statsOf(to);
    if (target === undefined) mkdirSync(to);
    else if (!target.isDirectory()) throw new Error(`${to} is not a plain directory in the fresh clone`);
  }
  const last = parts.at(-1);
  if (last !== undefined) copyMissing(join(from, last), join(to, last));
}

export function copyBuildOutputs(built: string, pristine: string, include: readonly string[]): void {
  for (const entry of include) copyEntry(built, pristine, entry);
}
