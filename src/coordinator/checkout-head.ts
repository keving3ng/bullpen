import { join, resolve } from 'node:path';
import { realFsOps } from '../fs-ops.js';
import type { ReadResult } from '../read-result.js';

const MAX_REF_BYTES = 4_096;
const MAX_PACKED_REFS_BYTES = 1_000_000;
const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^ref: (refs\/heads\/[\w./-]+)$/;

function lineIn(path: string): string | undefined {
  return realFsOps.kind(path) === 'file' ? realFsOps.readFile(path, MAX_REF_BYTES).trim() : undefined;
}

function gitDirOf(checkoutDir: string): string {
  const pointer = lineIn(join(checkoutDir, '.git'));
  return pointer === undefined ? join(checkoutDir, '.git') : resolve(checkoutDir, pointer.replace(/^gitdir: /, ''));
}

function packedCommit(commonDir: string, branch: string): string | undefined {
  const path = join(commonDir, 'packed-refs');
  if (realFsOps.kind(path) !== 'file') return undefined;
  return realFsOps.readFile(path, MAX_PACKED_REFS_BYTES).split('\n').find((line) => line.endsWith(` ${branch}`))?.split(' ')[0];
}

export function headCommitOf(checkoutDir: string): ReadResult<string> {
  try {
    const gitDir = gitDirOf(checkoutDir);
    const head = lineIn(join(gitDir, 'HEAD')) ?? '';
    const branch = BRANCH.exec(head)?.[1];
    const commonDir = resolve(gitDir, lineIn(join(gitDir, 'commondir')) ?? '.');
    const commit = branch === undefined || branch.includes('..') ? head : lineIn(join(commonDir, branch)) ?? packedCommit(commonDir, branch) ?? '';
    if (!COMMIT.test(commit)) throw new Error('the checkout names no commit');
    return { read: true, value: commit };
  } catch (error) {
    return { read: false, error };
  }
}
