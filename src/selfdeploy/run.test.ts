import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_FAIL, EXIT_OK, FALLBACK_DIFF_BASE, runSelfDeploy } from './run.js';
import type { SelfDeployDeps } from './run.js';

const TOKEN = 'minted-keg-token-value';
const HEAD = 'a'.repeat(40);
const LIVE = 'c'.repeat(40);
const DEPLOY_ID = 'b'.repeat(32);
const ENV = {
  WORKBENCH_TASK_ID: 'BULLPEN-31',
  KEG_URL: 'http://keg.test',
  KEG_AGENT: 'bullpen-coord-bullpen-BULLPEN-31',
  KEG_TOKEN_FILE: '/run/keg-token',
  BULLPEN_TICKET_TITLE: 'Fix the brief',
  BULLPEN_TICKET_ACCEPTANCE: 'Brief lists self-deploys',
};
const PASSING_REVIEW = JSON.stringify({ result: JSON.stringify({ findings: [] }) });

interface FakeOptions {
  status?: string;
  mainSha?: string;
  testsPass?: boolean;
  review?: string;
  recent?: { status: number; payload: unknown };
  submit?: { status: number; payload: unknown };
  liveIsAncestor?: boolean;
}

interface Fake {
  deps: SelfDeployDeps;
  gitCalls: string[][];
  printed: string[];
  posts: string[];
  order: string[];
  registered: string[];
  reviewerPrompts: string[];
}

function makeFake(options: FakeOptions = {}): Fake {
  const gitCalls: string[][] = [];
  const printed: string[] = [];
  const posts: string[] = [];
  const order: string[] = [];
  const registered: string[] = [];
  const reviewerPrompts: string[] = [];
  const git = async (args: string[]): Promise<string> => {
    gitCalls.push(args);
    if (args[0] === 'status') return options.status ?? '';
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? HEAD : options.mainSha ?? HEAD;
    if (args[0] === 'merge-base' && options.liveIsAncestor === false) throw new Error('not an ancestor');
    if (args[0] === 'diff') return '+const x = 1;';
    return '';
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const recent = options.recent ?? { status: 200, payload: [{ state: 'succeeded', commit_sha: LIVE }] };
      return new Response(JSON.stringify(recent.payload), { status: recent.status });
    }
    order.push('submit');
    posts.push(typeof init?.body === 'string' ? init.body : '');
    const submit = options.submit ?? { status: 202, payload: { self_deploy_id: DEPLOY_ID, state: 'queued' } };
    return new Response(JSON.stringify(submit.payload), { status: submit.status });
  }) as typeof fetch;
  const deps: SelfDeployDeps = {
    git,
    runTests: async () => { order.push('tests'); return options.testsPass ?? true; },
    claude: async (prompt) => { order.push('review'); reviewerPrompts.push(prompt); return options.review ?? PASSING_REVIEW; },
    fetch: fakeFetch,
    env: ENV,
    readTextFile: async () => `${TOKEN}\n`,
    registerSecret: (value) => registered.push(value),
    print: (line) => printed.push(line),
  };
  return { deps, gitCalls, printed, posts, order, registered, reviewerPrompts };
}

test('script refuses a dirty tree before fetching, testing or calling Keg', async () => {
  const fake = makeFake({ status: ' M src/x.ts' });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL);
  assert.deepEqual(fake.gitCalls, [['status', '--porcelain']]);
  assert.deepEqual(fake.order, []);
  assert.match(fake.printed.join('\n'), /not clean/);
});

test('script refuses a HEAD that is not origin/main after fetching', async () => {
  const fake = makeFake({ mainSha: 'd'.repeat(40) });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL);
  assert.ok(fake.gitCalls.some((args) => args[0] === 'fetch'));
  assert.deepEqual(fake.order, []);
  assert.match(fake.printed.join('\n'), /push to main first/);
});

test('a passing run tests and reviews, then submits and prints the self_deploy id and state', async () => {
  const fake = makeFake();
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.deepEqual(fake.order.slice(-1), ['submit']);
  assert.deepEqual(new Set(fake.order.slice(0, 2)), new Set(['tests', 'review']));
  assert.ok(fake.gitCalls.some((args) => args[0] === 'diff' && args[1] === `${LIVE}..HEAD`), 'diffs against the live commit');
  assert.deepEqual(JSON.parse(fake.posts[0] ?? ''), {
    commit_sha: HEAD,
    workbench_task_id: 'BULLPEN-31',
    idempotency_key: `BULLPEN-31-${HEAD}`,
    title: 'Fix the brief',
    reviewer_verdict: 'pass',
    reviewer_summary: 'reviewer: no findings',
  });
  assert.deepEqual(JSON.parse(fake.printed.at(-1) ?? ''), { self_deploy_id: DEPLOY_ID, state: 'queued' });
  assert.deepEqual(fake.registered, [TOKEN]);
  assert.ok(!fake.printed.join('\n').includes(TOKEN), 'token printed');
  assert.match(fake.reviewerPrompts[0] ?? '', /Brief lists self-deploys/);
});

test('tests and reviewer run at the same time', { timeout: 5_000 }, async () => {
  const fake = makeFake();
  let release: () => void = () => undefined;
  const testsBlocked = new Promise<void>((resolve) => { release = resolve; });
  let reviewStarted = false;
  fake.deps.runTests = async () => { await testsBlocked; return true; };
  const claude = fake.deps.claude;
  fake.deps.claude = async (prompt) => { reviewStarted = true; release(); return claude(prompt); };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.ok(reviewStarted);
});

test('a test failure or a reviewer block exits non-zero without submitting', async () => {
  const failing = makeFake({ testsPass: false });
  assert.equal(await runSelfDeploy(failing.deps), EXIT_FAIL);
  assert.equal(failing.posts.length, 0);
  assert.match(failing.printed.join('\n'), /tests failed/);
  const blocking = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [{ severity: 'important', text: 'misses acceptance' }] }) }) });
  assert.equal(await runSelfDeploy(blocking.deps), EXIT_FAIL);
  assert.equal(blocking.posts.length, 0);
  assert.match(blocking.printed.join('\n'), /reviewer important: misses acceptance/);
});

test('a Keg 409 exits non-zero with the code as the reason', async () => {
  const fake = makeFake({ submit: { status: 409, payload: { error: 'frozen', code: 'self_deploy_frozen' } } });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL);
  assert.equal(fake.printed.at(-1), 'self-deploy failed: keg refused: self_deploy_frozen');
});

test('the diff base falls back to HEAD~1 when Keg has no succeeded self-deploy or it is not an ancestor', async () => {
  const cases: FakeOptions[] = [
    { recent: { status: 404, payload: { error: 'Endpoint not found' } } },
    { recent: { status: 200, payload: [] } },
    { liveIsAncestor: false },
  ];
  for (const options of cases) {
    const fake = makeFake(options);
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
    assert.ok(fake.gitCalls.some((args) => args[0] === 'diff' && args[1] === `${FALLBACK_DIFF_BASE}..HEAD`), JSON.stringify(options));
  }
});

test('missing coordinator env refuses; a missing title falls back to the ticket id', async () => {
  const missing = makeFake();
  missing.deps.env = { ...ENV, KEG_TOKEN_FILE: undefined };
  assert.equal(await runSelfDeploy(missing.deps), EXIT_FAIL);
  assert.match(missing.printed.join('\n'), /KEG_TOKEN_FILE is not set/);
  const untitled = makeFake();
  untitled.deps.env = { ...ENV, BULLPEN_TICKET_TITLE: undefined };
  assert.equal(await runSelfDeploy(untitled.deps), EXIT_OK);
  assert.equal(JSON.parse(untitled.posts[0] ?? '{}').title, 'BULLPEN-31');
});
