import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubPullReader, failedCheckRuns, failedStatuses, parsePullUrl, pullViewFromJson, repoSlugOf } from './github-pulls.js';

const REPO = 'https://github.com/keving3ng/jonas-config.git';

test('repoSlugOf reads only https github.com owner/repo URLs', () => {
  assert.deepEqual(repoSlugOf(REPO), { owner: 'keving3ng', repo: 'jonas-config' });
  assert.deepEqual(repoSlugOf('https://github.com/keving3ng/jonas-config'), { owner: 'keving3ng', repo: 'jonas-config' });
  for (const bad of ['http://github.com/a/b.git', 'https://gitlab.com/a/b.git', 'https://github.com/a', 'https://x:y@github.com/a/b', 'https://github.com/a/b/c']) {
    assert.equal(repoSlugOf(bad), undefined, bad);
  }
});

test('parsePullUrl accepts only a pull request of the project repository', () => {
  assert.deepEqual(parsePullUrl('https://github.com/keving3ng/jonas-config/pull/42', REPO), { slug: { owner: 'keving3ng', repo: 'jonas-config' }, number: 42 });
  assert.deepEqual(parsePullUrl('https://github.com/Keving3ng/Jonas-Config/pull/42/', REPO)?.number, 42);
  for (const bad of [
    'https://github.com/keving3ng/other/pull/42',
    'https://github.com/evil/jonas-config/pull/42',
    'https://github.com/keving3ng/jonas-config/issues/42',
    'https://github.com/keving3ng/jonas-config/pull/0',
    'https://github.com/keving3ng/jonas-config/pull/42/files',
    'https://github.com.evil/keving3ng/jonas-config/pull/42',
    'http://github.com/keving3ng/jonas-config/pull/42',
    'not a url',
    '',
  ]) {
    assert.equal(parsePullUrl(bad, REPO), undefined, bad);
  }
});

test('pullViewFromJson reads state, merge, refs and auto-merge', () => {
  const view = pullViewFromJson({
    state: 'open', merged: false, merge_commit_sha: null, auto_merge: { merge_method: 'squash' },
    head: { ref: 'bullpen/INFRA-1', sha: 'a'.repeat(40), repo: { full_name: 'keving3ng/jonas-config' } },
    base: { ref: 'main', repo: { full_name: 'keving3ng/jonas-config' } },
  });
  assert.equal(view.autoMerge, true);
  assert.equal(view.headRef, 'bullpen/INFRA-1');
  assert.equal(view.headRepo, 'keving3ng/jonas-config');
  assert.equal(pullViewFromJson({ state: 'closed', merged: true, auto_merge: null, head: { ref: 'x', sha: 'y' }, base: { ref: 'main' } }).autoMerge, false);
  assert.throws(() => pullViewFromJson({ state: 'weird', head: {}, base: {} }));
});

test('failed checks and statuses are named; pending and passing ones are not', () => {
  assert.deepEqual(failedCheckRuns({ check_runs: [
    { name: 'keg-config Test', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' }, { name: 'slow', conclusion: null },
  ] }), ['keg-config Test']);
  assert.deepEqual(failedStatuses({ statuses: [{ context: 'ci', state: 'error' }, { context: 'ok', state: 'success' }, { context: 'p', state: 'pending' }] }), ['ci']);
});

test('the reader sends the token only as a Bearer header to api.github.com and never echoes error bodies', async () => {
  const requests: { url: string; auth: string | null }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, auth: new Headers(init.headers).get('authorization') });
    return new Response('secret body', { status: 404 });
  }) as unknown as typeof fetch;
  const reader = createGitHubPullReader({ fetch: fakeFetch });
  await assert.rejects(reader.readPull({ slug: { owner: 'keving3ng', repo: 'jonas-config' }, number: 3 }, 'tok-value'), (error: Error) => {
    assert.ok(!error.message.includes('secret body'));
    assert.ok(!error.message.includes('tok-value'));
    return true;
  });
  assert.deepEqual(requests, [{ url: 'https://api.github.com/repos/keving3ng/jonas-config/pulls/3', auth: 'Bearer tok-value' }]);
});
