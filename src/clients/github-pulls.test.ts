import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubPullOpener, createGitHubPullReader, openedPullNumber, isPullMergeCommit, failedCheckRuns, failedStatuses, githubDeploymentProblem, githubUiSmokeProof, parsePullUrl, pullViewFromJson, repoSlugOf } from './github-pulls.js';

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

test('pullViewFromJson reads state, merge and refs', () => {
  const view = pullViewFromJson({
    state: 'open', merged: false, merge_commit_sha: null, auto_merge: { merge_method: 'squash' },
    head: { ref: 'bullpen/INFRA-1', sha: 'a'.repeat(40), repo: { full_name: 'keving3ng/jonas-config' } },
    base: { ref: 'main', repo: { full_name: 'keving3ng/jonas-config' } },
  });
  assert.equal(view.headRef, 'bullpen/INFRA-1');
  assert.equal(view.headRepo, 'keving3ng/jonas-config');
  assert.throws(() => pullViewFromJson({ state: 'weird', head: {}, base: {} }));
});

test('failed checks and statuses are named; pending and passing ones are not', () => {
  assert.deepEqual(failedCheckRuns([
    { name: 'keg-config Test', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' }, { name: 'slow', conclusion: null },
  ]), ['keg-config Test']);
  assert.deepEqual(failedStatuses([{ context: 'ci', state: 'error' }, { context: 'ok', state: 'success' }, { context: 'p', state: 'pending' }]), ['ci']);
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

test('BULLPEN-790: directMainCommits walks first parents from head to base, past commits whose file list GitHub pages, and names commits not merged from a PR into main', async () => {
  const [base, viaPr, direct] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  const parents: Record<string, string> = { [direct]: viaPr, [viaPr]: base };
  const fakeFetch = (async (url: string) => {
    const match = /commits\/([0-9a-f]{40})(\/pulls)?(?:\?|$)/.exec(url);
    const sha = match?.[1] ?? '';
    if (match?.[2] !== undefined) {
      const pulls = sha === viaPr ? [{ merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: viaPr, base: { ref: 'main' } }] : [];
      return Response.json(pulls);
    }
    const headers: Record<string, string> = url.includes('/git/commits/') ? {} : { link: `<${url}?page=2>; rel="next"` };
    return Response.json({ parents: [{ sha: parents[sha] }] }, { headers });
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

test('BULLPEN-618: opening a jonas-config PR to main never asks GitHub to auto-merge it', async () => {
  const { opener, sent } = openerWith([{ status: 201, json: { number: 7 } }]);
  const opened = await opener.open(SLUG, 'bullpen/INFRA-9', 'INFRA-9: t', 'body', 'tok');
  assert.deepEqual(opened, { url: 'https://github.com/keving3ng/jonas-config/pull/7' });
  assert.deepEqual(sent.map((request) => [request.method, request.url, request.auth]), [['POST', 'https://api.test/repos/keving3ng/jonas-config/pulls', 'Bearer tok']]);
  assert.deepEqual(sent[0]?.body, { title: 'INFRA-9: t', head: 'bullpen/INFRA-9', base: 'main', body: 'body' });
});

test('BULLPEN-62 opener: an existing open PR (422) is reused', async () => {
  const { opener, sent } = openerWith([{ status: 422 }, { status: 200, json: [{ number: 3 }] }]);
  const opened = await opener.open(SLUG, 'bullpen/INFRA-9', 't', 'b', 'tok');
  assert.equal(opened.url, 'https://github.com/keving3ng/jonas-config/pull/3');
  assert.deepEqual(sent.map((request) => request.method), ['POST', 'GET']);
  assert.equal(sent[1]?.url, 'https://api.test/repos/keving3ng/jonas-config/pulls?state=open&base=main&head=keving3ng%3Abullpen%2FINFRA-9&per_page=1');
});

test('BULLPEN-62 opener: no PR opened and none open rejects; other statuses reject', async () => {
  await assert.rejects(openerWith([{ status: 422 }, { status: 200, json: [] }]).opener.open(SLUG, 'b', 't', 'b', 'tok'), /lists no open one/);
  await assert.rejects(openerWith([{ status: 403 }]).opener.open(SLUG, 'b', 't', 'b', 'tok'), /HTTP 403/);
  assert.throws(() => openedPullNumber({ number: 0 }));
});

test('BULLPEN-90, BULLPEN-745: a push commit counts as deployed only when its newest production deployment succeeded', async () => {
  const sha = 'd'.repeat(40);
  const slug = { owner: 'keving3ng', repo: 'site' };
  const at = (id: number, environment: string, extra: object = {}): unknown => ({ id, environment, production_environment: false, ...extra });
  const cases: Array<[string, unknown[], Record<number, string>, RegExp | undefined]> = [
    ['none recorded', [], {}, /records no deployment of commit/],
    ['success', [at(7, 'production')], { 7: 'success' }, undefined],
    ['deployed, then replaced', [at(7, 'production')], { 7: 'inactive' }, undefined],
    ['failure', [at(7, 'production')], { 7: 'failure' }, /latest state: failure/],
    ['still running', [at(7, 'production')], { 7: 'in_progress' }, /latest state: in_progress/],
    ['no status yet', [at(7, 'production')], {}, /latest state: none/],
    ['newest failed, older succeeded', [at(8, 'production'), at(7, 'production')], { 7: 'success', 8: 'failure' }, /latest state: failure/],
    ['newest failed, listed last', [at(7, 'production'), at(8, 'production')], { 7: 'success', 8: 'failure' }, /latest state: failure/],
    ['newest has no status, older succeeded', [at(8, 'production'), at(7, 'production')], { 7: 'success' }, /latest state: none/],
    ['newest succeeded, older failed', [at(8, 'production'), at(7, 'production')], { 7: 'failure', 8: 'success' }, undefined],
    ['preview only', [at(7, 'Preview')], { 7: 'success' }, /no production deployment of commit .*only: Preview/],
    ['preview and staging only', [at(8, 'staging'), at(7, 'Preview')], { 7: 'success', 8: 'success' }, /only: staging, Preview/],
    ['newer preview succeeded, production failed', [at(8, 'Preview'), at(7, 'Production')], { 7: 'failure', 8: 'success' }, /latest state: failure/],
    ['newer preview failed, production succeeded', [at(8, 'Preview'), at(7, 'Production')], { 7: 'success', 8: 'failure' }, undefined],
    ['GitHub Pages', [at(7, 'github-pages')], { 7: 'success' }, undefined],
    ['Cloudflare Pages production', [at(7, 'site (Production)')], { 7: 'success' }, undefined],
    ['Cloudflare Pages preview', [at(7, 'site (Preview)')], { 7: 'success' }, /only: site \(Preview\)/],
    ['another name marked as production', [at(7, 'live', { production_environment: true })], { 7: 'success' }, undefined],
  ];
  const deploymentFetch = (deployments: unknown[], states: Record<number, string>): typeof fetch => (async (url: string | URL | Request) => {
    const text = String(url);
    const id = /deployments\/(\d+)\/statuses/.exec(text)?.[1];
    if (id !== undefined) {
      const state = states[Number(id)];
      return Response.json(state === undefined ? [] : [{ state }]);
    }
    assert.ok(text.includes(`deployments?sha=${sha}`), text);
    return Response.json(deployments);
  }) as typeof fetch;
  for (const [name, deployments, states, expected] of cases) {
    const problem = await githubDeploymentProblem({ fetch: deploymentFetch(deployments, states) }, slug, sha, 'token');
    if (expected === undefined) assert.equal(problem, undefined, name);
    else assert.match(problem ?? 'reported as deployed', expected, name);
  }
  const unreadable = deploymentFetch([at(8, 'production', { id: 'x' }), at(7, 'production')], { 7: 'success' });
  await assert.rejects(githubDeploymentProblem({ fetch: unreadable }, slug, sha, 'token'), /deployment .*could not be read/, 'an unreadable deployment never falls back to an older success');
});

test('BULLPEN-134: ui-smoke proof needs the commit\'s ui-smoke job passed and its artifact kept; before is main\'s previous one', async () => {
  const sha = 'c'.repeat(40);
  const slug = { owner: 'keving3ng', repo: 'vivisualizer' };
  const artifact = (id: number, headSha: string, branch: string, expired = false): unknown => ({ id, name: 'ui-smoke', expired, workflow_run: { id: id * 10, head_sha: headSha, head_branch: branch } });
  const newestFirst = [artifact(9, 'd'.repeat(40), 'main'), artifact(8, sha, 'main'), artifact(7, 'e'.repeat(40), 'feature'), artifact(6, 'f'.repeat(40), 'main', true), artifact(5, 'b'.repeat(40), 'main')];
  const url = (id: number): string => `https://github.com/keving3ng/vivisualizer/actions/runs/${id * 10}/artifacts/${id}`;
  const cases: Array<[string, unknown[], unknown[], unknown]> = [
    ['passed, before is main\'s previous kept artifact', [{ id: 1, status: 'completed', conclusion: 'failure' }, { id: 2, status: 'completed', conclusion: 'success' }], newestFirst, { kind: 'passed', after: url(8), before: url(5) }],
    ['passed, nothing before', [{ id: 1, status: 'completed', conclusion: 'success' }], [artifact(8, sha, 'main')], { kind: 'passed', after: url(8), before: undefined }],
    ['no artifact kept', [{ id: 1, status: 'completed', conclusion: 'success' }], [artifact(8, sha, 'main', true)], 'pending'],
    ['re-run still running', [{ id: 1, status: 'completed', conclusion: 'success' }, { id: 2, status: 'in_progress', conclusion: null }], newestFirst, 'pending'],
    ['no job yet', [], newestFirst, 'pending'],
    ['newer re-run failed after an older pass', [{ id: 2, status: 'completed', conclusion: 'failure' }, { id: 1, status: 'completed', conclusion: 'success' }], newestFirst, 'failed'],
  ];
  for (const [name, checkRuns, artifacts, expected] of cases) {
    const fakeFetch = (async (input: string | URL | Request) => {
      const text = String(input);
      if (text.includes(`/commits/${sha}/check-runs?check_name=ui-smoke`)) return Response.json({ check_runs: checkRuns });
      assert.ok(text.includes('/actions/artifacts?name=ui-smoke'), text);
      return Response.json({ artifacts });
    }) as typeof fetch;
    const proof = await githubUiSmokeProof({ fetch: fakeFetch }, slug, sha, 'token');
    if (typeof expected === 'string') assert.equal(proof.kind, expected, name);
    else assert.deepEqual(proof, expected, name);
  }
});

function privateRepoFetch(answers: { runs: unknown; jobs?: unknown; status?: unknown[]; artifacts?: unknown[] }): typeof fetch {
  return (async (input: string | URL | Request) => {
    const path = String(input);
    if (path.includes('/check-runs')) return new Response('', { status: 403 });
    if (path.includes('/actions/artifacts')) return Response.json({ artifacts: answers.artifacts ?? [] });
    if (path.includes('/jobs')) return answers.jobs === 403 ? new Response('', { status: 403 }) : Response.json({ jobs: answers.jobs ?? [] });
    if (path.includes('/status?')) return Response.json({ statuses: answers.status ?? [] });
    assert.ok(path.includes('/actions/runs?head_sha='), path);
    return answers.runs === 403 ? new Response('', { status: 403 }) : Response.json(answers.runs);
  }) as typeof fetch;
}

const PRIVATE_SHA = 'c'.repeat(40);
const oneRun = (conclusion: string | null): unknown => ({ workflow_runs: [{ id: 5, name: 'CI', conclusion }] });

test('BULLPEN-655: when check runs answer 403, failures are read from Actions runs, jobs and commit statuses', async () => {
  const cases: Array<[string, Parameters<typeof privateRepoFetch>[0], string[] | RegExp]> = [
    ['failed job while the run is still going', { runs: oneRun(null), jobs: [{ name: 'test', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' }] }, ['test']],
    ['run that failed to start has no jobs', { runs: oneRun('startup_failure') }, ['CI']],
    ['failed commit status', { runs: { workflow_runs: [] }, status: [{ context: 'deploy', state: 'failure' }] }, ['deploy']],
    ['nothing reported', { runs: { workflow_runs: [] } }, []],
    ['Actions refused too', { runs: 403 }, /HTTP 403 .*actions\/runs/],
    ['unreadable Actions answer', { runs: {} }, /no workflow_runs/],
    ['run without an id', { runs: { workflow_runs: [{ name: 'CI', conclusion: null }] } }, /run has no id/],
    ['jobs refused', { runs: oneRun(null), jobs: 403 }, /HTTP 403 .*\/jobs/],
    ['unreadable jobs answer', { runs: oneRun(null), jobs: 'none' }, /no jobs/],
  ];
  for (const [name, answers, expected] of cases) {
    const reading = createGitHubPullReader({ fetch: privateRepoFetch(answers) }).readChecks(SLUG, PRIVATE_SHA, 'token');
    if (expected instanceof RegExp) await assert.rejects(reading, expected, name);
    else assert.deepEqual(await reading, { failed: expected }, name);
  }
});

test('BULLPEN-655: when check runs answer 403, the ui-smoke proof comes from the Actions job of that name', async () => {
  const artifacts = [{ id: 8, name: 'ui-smoke', workflow_run: { id: 5, head_sha: PRIVATE_SHA, head_branch: 'main' } }];
  const job = (name: string, conclusion: string): unknown => ({ id: 1, name, status: 'completed', conclusion });
  const cases: Array<[string, unknown[], string]> = [
    ['passed', [job('ui-smoke', 'success')], 'passed'],
    ['failed', [job('ui-smoke', 'failure')], 'failed'],
    ['only another job passed', [job('test', 'success')], 'pending'],
  ];
  for (const [name, jobs, expected] of cases) {
    const proof = await githubUiSmokeProof({ fetch: privateRepoFetch({ runs: oneRun('success'), jobs, artifacts }) }, SLUG, PRIVATE_SHA, 'token');
    assert.equal(proof.kind, expected, name);
  }
  const unread: Array<[string, Parameters<typeof privateRepoFetch>[0], RegExp]> = [
    ['Actions refused too', { runs: 403, artifacts }, /HTTP 403 .*actions\/runs/],
    ['unreadable Actions answer', { runs: {}, artifacts }, /no workflow_runs/],
    ['unreadable jobs answer', { runs: oneRun('success'), jobs: 'none', artifacts }, /no jobs/],
  ];
  for (const [name, answers, expected] of unread) {
    await assert.rejects(githubUiSmokeProof({ fetch: privateRepoFetch(answers) }, SLUG, PRIVATE_SHA, 'token'), expected, name);
  }
});

function pagedFetch(pages: Record<string, unknown[][]>, keys: Record<string, string>, asked: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const name = Object.keys(pages).find((suffix) => url.pathname.endsWith(suffix));
    assert.ok(name !== undefined, url.href);
    asked.push(`${name} ${url.searchParams.get('page') ?? ''}`);
    const page = Number(url.searchParams.get('page') ?? '1');
    const items = pages[name]?.[page - 1] ?? [];
    const key = keys[name];
    const next = page < (pages[name]?.length ?? 0) ? { link: `<${url.href}>; rel="next"` } : undefined;
    return Response.json(key === undefined ? items : { [key]: items }, next === undefined ? {} : { headers: next });
  }) as typeof fetch;
}

const LIST_KEYS = { '/check-runs': 'check_runs', '/status': 'statuses', '/actions/runs': 'workflow_runs', '/jobs': 'jobs', '/actions/artifacts': 'artifacts' };

test('BULLPEN-761: failed checks, statuses and jobs on a second page are reported', async () => {
  const passed = Array.from({ length: 100 }, (_, index) => ({ name: `ok-${index}`, conclusion: 'success' }));
  const checks = pagedFetch({ '/check-runs': [passed, [{ name: 'late', conclusion: 'failure' }]], '/status': [[{ context: 'early', state: 'error' }], [{ context: 'late-status', state: 'failure' }]] }, LIST_KEYS);
  assert.deepEqual(await createGitHubPullReader({ fetch: checks }).readChecks(SLUG, PRIVATE_SHA, 'token'), { failed: ['late', 'early', 'late-status'] });

  const actions = pagedFetch({ '/actions/runs': [[{ id: 1, name: 'one', conclusion: 'success' }], [{ id: 2, name: 'two', conclusion: null }]], '/jobs': [passed, [{ name: 'late-job', conclusion: 'failure' }]], '/status': [[]] }, LIST_KEYS);
  const refusingCheckRuns = (async (input: string, init: RequestInit) => (input.includes('/check-runs') ? new Response('', { status: 403 }) : actions(input, init))) as typeof fetch;
  assert.deepEqual(await createGitHubPullReader({ fetch: refusingCheckRuns }).readChecks(SLUG, PRIVATE_SHA, 'token'), { failed: ['late-job', 'late-job'] });
});

test('BULLPEN-761: open pull requests on both pages are listed, and a list that never ends is an error', async () => {
  const reader = createGitHubPullReader({ fetch: pagedFetch({ '/pulls': [[{ number: 1 }], [{ number: 2 }]] }, {}) });
  assert.deepEqual(await reader.openPullUrls(SLUG, 'b', 'token'), [1, 2].map((number) => `https://github.com/keving3ng/jonas-config/pull/${number}`));
  const endless = createGitHubPullReader({ fetch: pagedFetch({ '/pulls': Array.from({ length: 1_000 }, () => [{ number: 1 }]) }, {}) });
  await assert.rejects(endless.openPullUrls(SLUG, 'b', 'token'), /lists more for .*\/pulls than/);
});

test('BULLPEN-761: a deployment on the second page counts', async () => {
  const fetchPages = pagedFetch({ '/deployments': [[{ id: 1, environment: 'production' }], [{ id: 2, environment: 'production' }]], '/1/statuses': [[{ state: 'failure' }]], '/2/statuses': [[{ state: 'success' }]] }, {});
  assert.equal(await githubDeploymentProblem({ fetch: fetchPages }, SLUG, PRIVATE_SHA, 'token'), undefined);
});

test('BULLPEN-761: ui-smoke jobs and screenshots are found on later pages, and reading stops once both are', async () => {
  const artifact = (id: number, headSha: string): unknown => ({ id, name: 'ui-smoke', workflow_run: { id, head_sha: headSha, head_branch: 'main' } });
  const asked: string[] = [];
  const fetchPages = pagedFetch({
    '/check-runs': [[{ id: 1, status: 'completed', conclusion: 'failure' }], [{ id: 2, status: 'completed', conclusion: 'success' }]],
    '/actions/artifacts': [[artifact(9, 'd'.repeat(40))], [artifact(8, PRIVATE_SHA)], [artifact(7, 'e'.repeat(40))], [artifact(6, 'f'.repeat(40))]],
  }, LIST_KEYS, asked);
  const url = (id: number): string => `https://github.com/keving3ng/jonas-config/actions/runs/${id}/artifacts/${id}`;
  assert.deepEqual(await githubUiSmokeProof({ fetch: fetchPages }, SLUG, PRIVATE_SHA, 'token'), { kind: 'passed', after: url(8), before: url(7) });
  assert.deepEqual(asked.filter((line) => line.startsWith('/actions/artifacts')), ['/actions/artifacts 1', '/actions/artifacts 2', '/actions/artifacts 3']);
});
