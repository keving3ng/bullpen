/**
 * BULLPEN-163: the commits (BULLPEN-201: ids too, so a held ticket's can be reverted) a release carries, read by Bullpen itself (trusted git) from the fresh bare
 * repository it fetched main into (supervisor mainBundle), never from a directory a coordinator can write.
 */
import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';

/** With no usable base (Keg recorded no release commit), the last this many commits are read (as run.ts does). */
export const HISTORY_LIMIT = 50;
const MAIN_REF = 'refs/heads/main';
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };

async function isAncestor(git: GitRunner, repo: string, commit: string): Promise<boolean> {
  const result = await git(['-C', repo, '--no-replace-objects', 'merge-base', '--is-ancestor', commit, MAIN_REF], repo, NO_REPLACE_ENV);
  return result.code === 0;
}

/** One commit a release carries: its id and first message line. */
export interface MainCommit {
  sha: string;
  subject: string;
}

const FIELD_SEPARATOR = '\x00';

/** Commits of `base..main`, oldest first; the last HISTORY_LIMIT commits when `base` is unknown or not an ancestor. */
export async function mainCommitsSince(git: GitRunner, seedDir: string, base: string | undefined): Promise<MainCommit[]> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const usableBase = base !== undefined && (await isAncestor(git, repo, base));
  const range = usableBase ? [`${base}..${MAIN_REF}`] : ['-n', String(HISTORY_LIMIT), MAIN_REF];
  // git expands %x00 itself: a raw NUL in an argument is refused by execFile.
  const log = await git(['-C', repo, '--no-replace-objects', 'log', '--reverse', '--format=%H%x00%s', ...range], repo, NO_REPLACE_ENV);
  if (log.code !== 0) throw new Error(`git log of main failed (exit ${log.code})`);
  return log.stdout.split('\n').flatMap((line) => {
    const [sha, subject] = line.split(FIELD_SEPARATOR);
    return sha === undefined || subject === undefined || sha.trim() === '' ? [] : [{ sha: sha.trim(), subject: subject.trim() }];
  });
}
