import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { MAX_REVIEW_DIFF_CHARS } from '../selfdeploy/reviewer.js';
import { joinedCopies } from './join-copies.js';
import { releaseTickets } from './plan.js';

const MAIN_REF = 'refs/heads/main';
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };
const FIELD_SEPARATOR = '\x00';
const NUMSTAT_RECORD = /^\s*(\d+|-)\t(?:\d+|-)\t([\s\S]+)$/;
const BINARY = '-';
const DOTFILE = /(^|\/)\./;
const PLAIN_DIFF = ['--format=', '--no-renames', '--no-ext-diff', '--no-textconv'];

export async function runInSeed(git: GitRunner, repo: string, args: readonly string[]): Promise<string> {
  const result = await git(['-C', repo, '--no-replace-objects', ...args], repo, NO_REPLACE_ENV);
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${result.code})`);
  return result.stdout;
}

export async function commitsNaming(git: GitRunner, seedDir: string, ticket: string): Promise<string[]> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const log = await runInSeed(git, repo, ['log', '--reverse', '--format=%H%x00%s', MAIN_REF]);
  const copies = await joinedCopies((args) => runInSeed(git, repo, args), MAIN_REF);
  return log.split('\n').flatMap((line) => {
    const [sha = '', subject = ''] = line.split(FIELD_SEPARATOR);
    return !copies.has(sha) && releaseTickets([subject]).includes(ticket) ? [sha] : [];
  });
}

async function mergeFlags(git: GitRunner, repo: string, sha: string): Promise<string[] | undefined> {
  const parents = (await runInSeed(git, repo, ['rev-list', '--parents', '--no-walk', sha])).trim().split(' ').length - 1;
  if (parents > 2) return undefined;
  return parents > 1 ? ['--remerge-diff'] : [];
}

function isReadable(numstat: string): boolean {
  return numstat.split(FIELD_SEPARATOR).filter((record) => record.trim() !== '').every((record) => {
    const [, added, path] = NUMSTAT_RECORD.exec(record) ?? [];
    return added !== undefined && added !== BINARY && path !== undefined && !DOTFILE.test(path);
  });
}

async function commitDiff(git: GitRunner, repo: string, sha: string): Promise<string | undefined> {
  const merge = await mergeFlags(git, repo, sha);
  if (merge === undefined) return undefined;
  if (!isReadable(await runInSeed(git, repo, ['show', ...PLAIN_DIFF, ...merge, '--numstat', '-z', sha]))) return undefined;
  return runInSeed(git, repo, ['show', ...PLAIN_DIFF, ...merge, '--text', sha]);
}

export async function ticketDiff(git: GitRunner, seedDir: string, commits: readonly string[]): Promise<string | undefined> {
  const repo = join(seedDir, SEED_REPO_NAME);
  let whole = '';
  for (const sha of commits) {
    const one = await commitDiff(git, repo, sha);
    if (one === undefined) return undefined;
    whole += one;
    if (whole.length > MAX_REVIEW_DIFF_CHARS) return undefined;
  }
  return whole.trim() === '' ? undefined : whole;
}
