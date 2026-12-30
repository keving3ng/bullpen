import { join } from 'node:path';
import type { Bounded } from '../clients/bounded.js';
import { boundedLog } from '../coordinator/git.js';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { joinedCopies } from './join-copies.js';
import { runInSeed } from './ticket-diff.js';

const HISTORY_LIMIT = 50;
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

export async function mainCommitsSince(git: GitRunner, seedDir: string, base: string | undefined): Promise<Bounded<MainCommit>> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const inRepo = (args: readonly string[]): Promise<string> => runInSeed(git, repo, args);
  const usableBase = base !== undefined && (await isAncestor(git, repo, base));
  const listed = usableBase ? await commitsAfter(inRepo, base) : await newestCommits(inRepo);
  const copies = await joinedCopies(inRepo, MAIN_REF);
  return { ...listed, items: listed.items.filter(({ sha }) => !copies.has(sha)) };
}

async function commitsAfter(inRepo: (args: readonly string[]) => Promise<string>, base: string): Promise<Bounded<MainCommit>> {
  const log = await inRepo(['log', '--reverse', '--format=%H%x00%s', `${base}..${MAIN_REF}`]);
  const items = log.split('\n').flatMap((line) => {
    const [sha, subject] = line.split(FIELD_SEPARATOR);
    return sha === undefined || subject === undefined || sha.trim() === '' ? [] : [{ sha: sha.trim(), subject: subject.trim() }];
  });
  return { items };
}

async function newestCommits(inRepo: (args: readonly string[]) => Promise<string>): Promise<Bounded<MainCommit>> {
  const log = await boundedLog((options) => inRepo(['log', ...options, MAIN_REF]), { limit: HISTORY_LIMIT, fields: ['%H', '%s'] });
  return { ...log, items: log.items.map(([sha, subject]) => ({ sha, subject: subject.trim() })).reverse() };
}
