import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitStateAt } from './still-present.js';
import type { GitRunner } from '../coordinator/worktree.js';

test('BULLPEN-609: a commit later removed (BULLPEN-387) reads as removed or partly removed, never as in effect', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'still-present-'));
  const raw = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  const commit = (files: Record<string, string>): string => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
    raw('add', '-A');
    raw('commit', '--quiet', '-m', 'change');
    return raw('rev-parse', 'HEAD').trim();
  };
  const git: GitRunner = async (args) => ({ code: 0, stdout: execFileSync('git', args, { encoding: 'utf8' }), stderr: '' });
  try {
    raw('init', '--quiet', '-b', 'main');
    commit({ one: 'a\n', two: 'b\n' });
    const fix = commit({ one: 'a\nfirst fix\n', two: 'b\nsecond fix\n' });
    const states = [await commitStateAt(git, repo, 'HEAD', fix)];
    commit({ one: 'a\n' });
    states.push(await commitStateAt(git, repo, 'HEAD', fix));
    commit({ two: 'b\n' });
    states.push(await commitStateAt(git, repo, 'HEAD', fix));
    raw('commit', '--quiet', '--allow-empty', '-m', 'nothing to check');
    states.push(await commitStateAt(git, repo, 'HEAD', raw('rev-parse', 'HEAD').trim()));
    assert.deepEqual(states, ['in effect', 'partly removed', 'removed', 'state unknown']);
    await assert.rejects(commitStateAt(git, repo, 'HEAD', '--output=x'), /not a full commit id/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
