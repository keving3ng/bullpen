import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGitRunner } from '../coordinator/git.js';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { mainCommitsSince } from './history.js';

test('BULLPEN-775: without a usable base the 50 newest commits are read oldest first, and one commit more says the range was cut', async (context) => {
  for (const [count, expected] of [[50, { first: 'BULLPEN-1: work', cutAt: undefined }], [51, { first: 'BULLPEN-2: work', cutAt: 50 }]] as const) {
    const seed = mkdtempSync(join(tmpdir(), 'history-'));
    context.after(() => rmSync(seed, { recursive: true, force: true }));
    const repo = join(seed, SEED_REPO_NAME);
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', repo]);
    const commits = Array.from({ length: count }, (_, index) => `BULLPEN-${index + 1}: work`).map((subject, index) => `commit refs/heads/main\ncommitter t <t@t> ${1_800_000_000 + index} +0000\ndata ${subject.length}\n${subject}\n`);
    execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: commits.join('') });
    const read = await mainCommitsSince(createGitRunner(), seed, undefined);
    assert.deepEqual([read.items.length, read.items[0]?.subject, read.items.at(-1)?.subject, read.cutAt], [50, expected.first, `BULLPEN-${count}: work`, expected.cutAt], String(count));
  }
});
