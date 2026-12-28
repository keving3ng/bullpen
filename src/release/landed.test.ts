import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchLiveRecorder } from '../clients/workbench.js';
import { createGitRunner } from '../coordinator/git.js';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { landedTickets } from './landed.js';
import { recordLive } from './live-record.js';

test('BULLPEN-609: a ticket is live only while its own work is in the released code, whatever later commits say about it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'landed-'));
  const repo = join(dir, SEED_REPO_NAME);
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const commit = (message: string, files: Record<string, string>): string => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(repo, file), text);
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  try {
    execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
    commit('start', { rows: 'kept\n', other: 'kept\n', helpers: 'kept\n' });
    const fix = commit('BULLPEN-387: replace interrupted rows', { rows: 'kept\nreplace\n', helpers: 'kept\nmeasured\n' });
    commit('BULLPEN-5: add a total', { other: 'kept\ntotal\n' });
    commit('BULLPEN-5 (review): name the total', { other: 'kept\ngrand total\n' });
    const reverted = commit('BULLPEN-6: add a flag', { flag: 'on\n' });
    git('revert', '--no-edit', reverted);
    commit('Tidy rows\n\nBody names BULLPEN-7 only', { seven: 'seven\n' });
    git('checkout', '--quiet', '-b', 'side');
    commit('unrelated side work', { side: 'side\n' });
    git('checkout', '--quiet', 'main');
    commit('unrelated main work', { main: 'main\n' });
    git('merge', '--quiet', '--no-ff', '-m', 'BULLPEN-5: merge side', 'side');
    commit('unrelated rewrite', { side: 'changed\n' });
    commit('BULLPEN-8/9: add a switch', { switch: 'on\n' });
    commit('BULLPEN-9: remove the switch and test it is gone', { switch: '', gone: 'gone\n' });
    const before = git('rev-parse', 'HEAD');
    commit('Fix the release: BULLPEN-387 dead helpers removed\n\nBULLPEN-387: the replacement was removed', { rows: 'kept\n', helpers: 'kept\n' });
    const ids = ['BULLPEN-387', 'BULLPEN-5', 'BULLPEN-6', 'BULLPEN-7', 'BULLPEN-38', 'BULLPEN-8', 'BULLPEN-9'];
    const states = async (head: string): Promise<string[]> => Object.entries(await landedTickets(createGitRunner(), dir, head, ids)).map(([id, { state }]) => `${id} ${state}`);
    assert.deepEqual(await states(before), ['BULLPEN-387 in_effect', 'BULLPEN-5 in_effect', 'BULLPEN-6 removed', 'BULLPEN-7 unknown', 'BULLPEN-8 removed', 'BULLPEN-9 removed']);
    assert.deepEqual((await states(git('rev-parse', 'HEAD')))[0], 'BULLPEN-387 removed');
    const partly = commit('Restore one helper', { helpers: 'kept\nmeasured\n' });
    assert.deepEqual((await states(partly))[0], 'BULLPEN-387 partly_removed');
    assert.deepEqual((await landedTickets(createGitRunner(), dir, partly, ids))['BULLPEN-387']?.commits, [fix]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-609: a Workbench that refuses the landed map still gets the release and what was confirmed', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const record = createWorkbenchLiveRecorder({
    baseUrl: 'https://wb.test', agent: 'bullpen-release',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return 'landed' in body ? new Response('{"error": "Unknown live release fields: landed"}', { status: 400 }) : new Response('{"closed": []}', { status: 201 });
    },
  });
  const sha = 'a'.repeat(40);
  const confirmed = () => ({ 'BULLPEN-1': { commits: [sha], asked: { title: 't', description: '', acceptance: '', work_type: 'planned', labels: [] } } });
  const outcome = await recordLive(record, { projectId: 'bullpen', releaseId: 'rel', commit: sha, shipped: [], confirmed, landed: { 'BULLPEN-2': { state: 'in_effect', commits: [sha] } } });
  assert.equal(outcome.state, 'recorded');
  assert.deepEqual(bodies.map((body) => ['landed' in body, 'confirmed' in body]), [[true, true], [false, true]]);
});
