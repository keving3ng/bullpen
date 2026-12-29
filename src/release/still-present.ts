import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { runInSeed } from './ticket-diff.js';
import { isCommitSha } from '../coordinator/landed-commits.js';

const SUBSTANTIVE = /[\p{L}\p{N}]/u;
const PATH_SEPARATOR = '\x00';

type LineCounts = ReadonlyMap<string, number>;

interface LineChange {
  net: number;
  countAfterAdding: number;
  countAfterRemoving: number;
}

interface FileChange {
  deleted: boolean;
  lines: Map<string, LineChange>;
}

async function linesAt(git: GitRunner, repo: string, revision: string, path: string): Promise<LineCounts | undefined> {
  if ((await runInSeed(git, repo, ['ls-tree', '-z', revision, '--', `:(literal)${path}`])) === '') return undefined;
  const counts = new Map<string, number>();
  for (const line of (await runInSeed(git, repo, ['cat-file', 'blob', `${revision}:${path}`])).split('\n')) {
    if (SUBSTANTIVE.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function addChange(file: FileChange, before: LineCounts, after: LineCounts): void {
  for (const line of new Set([...before.keys(), ...after.keys()])) {
    const count = after.get(line) ?? 0;
    const delta = count - (before.get(line) ?? 0);
    if (delta === 0) continue;
    const change = file.lines.get(line) ?? { net: 0, countAfterAdding: 0, countAfterRemoving: 0 };
    change.net += delta;
    if (delta > 0) change.countAfterAdding = count;
    else change.countAfterRemoving = count;
    file.lines.set(line, change);
  }
}

async function ticketChanges(git: GitRunner, repo: string, commits: readonly string[]): Promise<Map<string, FileChange>> {
  const files = new Map<string, FileChange>();
  for (const sha of commits) {
    if (!isCommitSha(sha)) throw new Error('not a full commit id');
    const names = await runInSeed(git, repo, ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${sha}^`, sha]);
    for (const path of names.split(PATH_SEPARATOR).filter((name) => name !== '')) {
      const before = await linesAt(git, repo, `${sha}^`, path);
      const after = await linesAt(git, repo, sha, path);
      const file = files.get(path) ?? { deleted: false, lines: new Map<string, LineChange>() };
      file.deleted = after === undefined;
      addChange(file, before ?? new Map(), after ?? new Map());
      files.set(path, file);
    }
  }
  return files;
}

function isLineKept(change: LineChange, atHead: number): boolean {
  if (change.net > 0) return atHead >= change.countAfterAdding;
  return change.net === 0 || atHead <= change.countAfterRemoving;
}

function isFileKept(file: FileChange, atHead: LineCounts | undefined): boolean {
  if (file.deleted && atHead !== undefined) return false;
  return [...file.lines].every(([line, change]) => isLineKept(change, atHead?.get(line) ?? 0));
}

function hasSomethingToCheck(file: FileChange): boolean {
  return file.deleted || [...file.lines.values()].some((change) => change.net !== 0);
}

export async function isStillPresent(git: GitRunner, seedDir: string, head: string, commits: readonly string[]): Promise<boolean> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const changes = await ticketChanges(git, repo, commits);
  for (const [path, file] of changes) {
    if (!isFileKept(file, await linesAt(git, repo, head, path))) return false;
  }
  return [...changes.values()].some(hasSomethingToCheck);
}

export async function commitStateAt(git: GitRunner, repo: string, head: string, commit: string): Promise<'in effect' | 'partly removed' | 'removed' | 'state unknown'> {
  const files = [...(await ticketChanges(git, repo, [commit]))].filter(([, file]) => hasSomethingToCheck(file));
  if (files.length === 0) return 'state unknown';
  const kept: boolean[] = [];
  for (const [path, file] of files) kept.push(isFileKept(file, await linesAt(git, repo, head, path)));
  if (kept.every(Boolean)) return 'in effect';
  return kept.some(Boolean) ? 'partly removed' : 'removed';
}

export type TicketState = 'in_effect' | 'partly_removed' | 'removed' | 'unknown';

function keptChanges(file: FileChange, atHead: LineCounts | undefined): boolean[] {
  const lines = [...file.lines].filter(([, change]) => change.net !== 0).map(([line, change]) => isLineKept(change, atHead?.get(line) ?? 0));
  return file.deleted ? [atHead === undefined, ...lines] : lines;
}

export async function ticketStateAt(git: GitRunner, repo: string, head: string, commits: readonly string[]): Promise<TicketState> {
  const checked: boolean[] = [];
  for (const [path, file] of await ticketChanges(git, repo, commits)) checked.push(...keptChanges(file, await linesAt(git, repo, head, path)));
  if (checked.length === 0) return 'unknown';
  if (checked.every(Boolean)) return 'in_effect';
  return checked.some(Boolean) ? 'partly_removed' : 'removed';
}
