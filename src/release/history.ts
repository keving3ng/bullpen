import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { joinedCopies } from './join-copies.js';
import { runInSeed } from './ticket-diff.js';

export const HISTORY_LIMIT = 50;
const MAIN_REF = 'refs/heads/main';
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };

async function isAncestor(git: GitRunner, repo: string, commit: string): Promise<boolean> {
  const result = await git(['-C', repo, '--no-replace-objects', 'merge-base', '--is-ancestor', commit, MAIN_REF], repo, NO_REPLACE_ENV);
  return result.code === 0;
}

export interface MainCommit {
  sha: string;
  subject: string;
}

const FIELD_SEPARATOR = '\x00';

export async function mainCommitsSince(git: GitRunner, seedDir: string, base: string | undefined): Promise<MainCommit[]> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const usableBase = base !== undefined && (await isAncestor(git, repo, base));
  const range = usableBase ? [`${base}..${MAIN_REF}`] : ['-n', String(HISTORY_LIMIT), MAIN_REF];
  const log = await git(['-C', repo, '--no-replace-objects', 'log', '--reverse', '--format=%H%x00%s', ...range], repo, NO_REPLACE_ENV);
  if (log.code !== 0) throw new Error(`git log of main failed (exit ${log.code})`);
  const copies = await joinedCopies((args) => runInSeed(git, repo, args), MAIN_REF);
  return log.stdout.split('\n').flatMap((line) => {
    const [sha, subject] = line.split(FIELD_SEPARATOR);
    return sha === undefined || subject === undefined || sha.trim() === '' || copies.has(sha.trim()) ? [] : [{ sha: sha.trim(), subject: subject.trim() }];
  });
}
