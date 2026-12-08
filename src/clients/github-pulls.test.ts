import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubPullOpener, createGitHubPullReader, openedPullFromJson, isPullMergeCommit, failedCheckRuns, failedStatuses, githubDeploymentProblem, parsePullUrl, pullViewFromJson, repoSlugOf } from './github-pulls.js';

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

test('directMainCommits walks first parents from head to base and names commits not merged from a PR into main', async () => {
  const [base, viaPr, direct] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  const parents: Record<string, string> = { [direct]: viaPr, [viaPr]: base };
  const fakeFetch = (async (url: string) => {
    const match = /commits\/([0-9a-f]{40})(\/pulls)?$/.exec(url);
    const sha = match?.[1] ?? '';
    if (match?.[2] !== undefined) {
      const pulls = sha === viaPr ? [{ merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: viaPr, base: { ref: 'main' } }] : [];
      return Response.json(pulls);
    }
    return Response.json({ parents: [{ sha: parents[sha] }] });
  }) as unknown as typeof fetch;
  const reader = createGitHubPullReader({ fetch: fakeFetch });
  const slug = { owner: 'keving3ng', repo: 'jonas-config' };
  assert.deepEqual(await reader.directMainCommits(slug, base, direct, 't'), [direct]);
  assert.deepEqual(await reader.directMainCommits(slug, base, viaPr, 't'), []);
  await assert.rejects(reader.directMainCommits(slug, 'd'.repeat(40), direct, 't'));
});

test('isPullMergeCommit needs a merged PR into main whose merge commit is the sha', () => {
  const sha = 'e'.repeat(40);
  assert.equal(isPullMergeCommit([{ merged_at: 'x', merge_commit_sha: sha, base: { ref: 'main' } }], sha), true);
  assert.equal(isPullMergeCommit([{ merged_at: null, merge_commit_sha: sha, base: { ref: 'main' } }], sha), false);
  assert.equal(isPullMergeCommit([{ merged_at: 'x', merge_commit_sha: 'f'.repeat(40), base: { ref: 'main' } }], sha), false);
  assert.equal(isPullMergeCommit([{ merged_at: 'x', merge_commit_sha: sha, base: { ref: 'dev' } }], sha), false);
});

interface SentRequest { method: string; url: string; body: unknown; auth: string | null }

function openerWith(responses: Array<{ status: number; json?: unknown }>): { opener: ReturnType<typeof createGitHubPullOpener>; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    sent.push({ method: String(init.method), url, body: init.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init.headers).get('Authorization') });
    const next = responses.shift() ?? { status: 500 };
    return new Response(next.json === undefined ? null : JSON.stringify(next.json), { status: next.status });
  }) as typeof fetch;
  return { opener: createGitHubPullOpener({ fetch: fakeFetch, apiUrl: 'https://api.test' }), sent };
}

const SLUG = { owner: 'keving3ng', repo: 'jonas-config' };

test('BULLPEN-62 opener: opens the PR to main, then asks for squash auto-merge with the node id', async () => {
  const { opener, sent } = openerWith([{ status: 201, json: { number: 7, node_id: 'PR_n7' } }, { status: 200, json: { data: {} } }]);
  const opened = await opener.open(SLUG, 'bullpen/INFRA-9', 'INFRA-9: t', 'body', 'tok');
  assert.deepEqual(opened, { url: 'https://github.com/keving3ng/jonas-config/pull/7' });
  assert.equal(sent[0]?.url, 'https://api.test/repos/keving3ng/jonas-config/pulls');
  assert.deepEqual(sent[0]?.body, { title: 'INFRA-9: t', head: 'bullpen/INFRA-9', base: 'main', body: 'body' });
  assert.equal(sent[1]?.url, 'https://api.test/graphql');
  assert.deepEqual((sent[1]?.body as { variables: unknown }).variables, { id: 'PR_n7' });
  assert.match(String((sent[1]?.body as { query: string }).query), /enablePullRequestAutoMerge.*SQUASH/);
  assert.ok(sent.every((request) => request.auth === 'Bearer tok'));
});

test('BULLPEN-62 opener: an existing open PR (422) is reused; a refused auto-merge is reported, not thrown', async () => {
  const { opener, sent } = openerWith([
    { status: 422 },
    { status: 200, json: [{ number: 3, node_id: 'PR_n3' }] },
    { status: 200, json: { errors: [{ message: 'Pull request is in clean status' }] } },
  ]);
  const opened = await opener.open(SLUG, 'bullpen/INFRA-9', 't', 'b', 'tok');
  assert.equal(opened.url, 'https://github.com/keving3ng/jonas-config/pull/3');
  assert.match(opened.autoMergeError ?? '', /clean status/);
  assert.equal(sent[1]?.url, 'https://api.test/repos/keving3ng/jonas-config/pulls?state=open&base=main&head=keving3ng%3Abullpen%2FINFRA-9');
});

test('BULLPEN-62 opener: no PR opened and none open rejects; other statuses reject', async () => {
  await assert.rejects(openerWith([{ status: 422 }, { status: 200, json: [] }]).opener.open(SLUG, 'b', 't', 'b', 'tok'), /lists no open one/);
  await assert.rejects(openerWith([{ status: 403 }]).opener.open(SLUG, 'b', 't', 'b', 'tok'), /HTTP 403/);
  assert.throws(() => openedPullFromJson({ number: 1 }));
});

test('BULLPEN-90: a push commit counts as deployed only when one of its GitHub deployments succeeded', async () => {
  const sha = 'd'.repeat(40);
  const slug = { owner: 'keving3ng', repo: 'site' };
  const cases: Array<[unknown[], string | undefined, boolean]> = [
    [[], undefined, false],
    [[{ id: 7 }], 'success', true],
    [[{ id: 7 }], 'inactive', true],
    [[{ id: 7 }], 'failure', false],
    [[{ id: 7 }], 'in_progress', false],
  ];
  for (const [deployments, state, deployed] of cases) {
    const fakeFetch = (async (url: string | URL | Request) => {
      const text = String(url);
      if (text.includes('/statuses')) return new Response(JSON.stringify(state === undefined ? [] : [{ state }]));
      assert.ok(text.includes(`deployments?sha=${sha}`), text);
      return new Response(JSON.stringify(deployments));
    }) as typeof fetch;
    const problem = await githubDeploymentProblem({ fetch: fakeFetch }, slug, sha, 'token');
    assert.equal(problem === undefined, deployed, `${deployments.length} ${state ?? ''}`);
  }
});
