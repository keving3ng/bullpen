import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGitRunner } from '../coordinator/git.js';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { mainCommitsSince } from './history.js';
import { JOIN_SUBJECT } from './join-copies.js';
import { commitsNaming } from './ticket-diff.js';

const ENV = { PATH: process.env['PATH'] ?? '', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() };

test('BULLPEN-678: the copies a release join brings in are not main\'s work, and a merge that changes files hides nothing', async (context) => {
  const seed = mkdtempSync(join(tmpdir(), 'join-copies-'));
  context.after(() => rmSync(seed, { recursive: true, force: true }));
  const repo = join(seed, SEED_REPO_NAME);
  mkdirSync(repo);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim();
  const commit = (path: string, subject: string): string => {
    writeFileSync(join(repo, path), subject);
    git('add', '-A');
    git('commit', '--quiet', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '-b', 'main');
  const base = commit('base', 'base');
  const held = commit('held', 'BULLPEN-1: held');
  const shipped = commit('shipped', 'BULLPEN-2: shipped');
  git('checkout', '--quiet', '-b', 'candidate', base);
  git('cherry-pick', shipped);
  const copy = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '-s', 'ours', '-m', JOIN_SUBJECT, 'candidate');
  const joined = git('rev-parse', 'HEAD');
  const runner = createGitRunner();
  assert.deepEqual((await mainCommitsSince(runner, seed, base)).items.map(({ sha }) => sha), [held, shipped, joined]);
  assert.deepEqual(await commitsNaming(runner, seed, 'BULLPEN-2'), [shipped]);
  git('checkout', '--quiet', '-b', 'work', 'main');
  const real = commit('work', 'BULLPEN-3: real');
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '-m', JOIN_SUBJECT, 'work');
  assert.deepEqual(await commitsNaming(runner, seed, 'BULLPEN-3'), [real]);
  assert.notEqual(copy, shipped);
});
