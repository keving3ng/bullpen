import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTEMPT_FILE_NAME, BLOCKED_TICKETS_PREFIX, EXIT_AWAITING_APPROVAL, EXIT_CHANGE_REFUSED, EXIT_FAIL, EXIT_KEG_BUSY, EXIT_OK, FALLBACK_DIFF_BASE, parseShortstat, runSelfDeploy } from './run.js';
import type { SelfDeployDeps } from './run.js';
import { ticketsNamedBy } from './scope-check.js';

const TOKEN = 'minted-keg-token-value';
const HEAD = 'a'.repeat(40);
const LIVE = 'c'.repeat(40);
const DEPLOY_ID = 'b'.repeat(32);
const ENV = {
  WORKBENCH_TASK_ID: 'BULLPEN-31',
  KEG_URL: 'http://keg.test',
  KEG_AGENT: 'bullpen-coord-bullpen-BULLPEN-31',
  KEG_TOKEN_FILE: '/run/keg-token',
  BULLPEN_SELF_DEPLOY_FILE: '/run/self-deploy.json',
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
  /** GET .../releases; default 403 (the minted credential may not read it). */
  releases?: { status: number; payload: unknown };
  /** Output of `git log` for the ticket-range fallback. */
  log?: string;
  /** Bodies of successive `GET .../self-deploys/<id>` polls; the last one repeats. */
  polls?: unknown[];
  /** Output of `git diff base..HEAD` (the reviewed diff). */
  diff?: string;
}

const POLL_INTERVAL_MS = 20_000;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;

function deployView(state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: DEPLOY_ID, state, release_id: null, watch: { result: null, reason: null }, error: null, code: null, ...extra };
}

const SUCCEEDED_VIEW = deployView('succeeded', { release_id: 'rel-42', watch: { result: 'passed', reason: null } });

interface Fake {
  deps: SelfDeployDeps;
  gitCalls: string[][];
  printed: string[];
  posts: string[];
  order: string[];
  registered: string[];
  reviewerPrompts: string[];
  pollUrls: string[];
  sleeps: number[];
  writes: { path: string; content: string; atPoll: number }[];
}

function makeFake(options: FakeOptions = {}): Fake {
  const gitCalls: string[][] = [];
  const printed: string[] = [];
  const posts: string[] = [];
  const order: string[] = [];
  const registered: string[] = [];
  const reviewerPrompts: string[] = [];
  const pollUrls: string[] = [];
  const sleeps: number[] = [];
  const writes: { path: string; content: string; atPoll: number }[] = [];
  const polls = options.polls ?? [SUCCEEDED_VIEW];
  let clock = 0;
  const git = async (args: string[]): Promise<string> => {
    gitCalls.push(args);
    if (args[0] === 'status') return options.status ?? '';
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? HEAD : options.mainSha ?? HEAD;
    if (args[0] === 'merge-base' && options.liveIsAncestor === false) throw new Error('not an ancestor');
    if (args[0] === 'diff') return options.diff ?? '+const x = 1;';
    if (args[0] === 'log') return options.log ?? '';
    return '';
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && String(input).endsWith('/releases')) {
      const releases = options.releases ?? { status: 403, payload: { error: 'forbidden' } };
      return new Response(JSON.stringify(releases.payload), { status: releases.status });
    }
    if (method === 'GET' && String(input).includes('?limit=')) {
      const recent = options.recent ?? { status: 200, payload: { items: [{ state: 'succeeded', commit_sha: LIVE }] } };
      return new Response(JSON.stringify(recent.payload), { status: recent.status });
    }
    if (method === 'GET') {
      pollUrls.push(String(input));
      const body = polls[Math.min(pollUrls.length - 1, polls.length - 1)];
      return new Response(JSON.stringify(body), { status: 200 });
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
    readTextFile: async (path) => {
      if (path.endsWith(ATTEMPT_FILE_NAME)) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      return `${TOKEN}\n`;
    },
    writeTextFile: async (path, content) => { writes.push({ path, content, atPoll: pollUrls.length }); },
    registerSecret: (value) => registered.push(value),
    print: (line) => printed.push(line),
    poll: {
      intervalMs: POLL_INTERVAL_MS,
      timeoutMs: POLL_TIMEOUT_MS,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      now: () => clock,
    },
  };
  return { deps, gitCalls, printed, posts, order, registered, reviewerPrompts, pollUrls, sleeps, writes };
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
  assert.ok(fake.printed.includes(JSON.stringify({ self_deploy_id: DEPLOY_ID, state: 'queued' })), 'prints the 202');
  assert.deepEqual(JSON.parse(fake.printed.at(-1) ?? ''), { self_deploy_id: DEPLOY_ID, state: 'succeeded', release_id: 'rel-42', watch: 'passed' });
  assert.deepEqual(fake.pollUrls, [`http://keg.test/api/services/bullpen/self-deploys/${DEPLOY_ID}`]);
  assert.deepEqual(fake.registered, [TOKEN]);
  assert.ok(!fake.printed.join('\n').includes(TOKEN), 'token printed');
  assert.match(fake.reviewerPrompts[0] ?? '', /Brief lists self-deploys/);
});
test('BULLPEN-163: the attempt id comes only from the file beside the token file; the env var is ignored', async () => {
  const keyWith = async (env: Record<string, string | undefined>, attemptFile: string | undefined): Promise<unknown> => {
    const fake = makeFake();
    fake.deps.env = env;
    fake.deps.readTextFile = async (path) => {
      if (path === `/run/${ATTEMPT_FILE_NAME}`) {
        if (attemptFile === undefined) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        return `${attemptFile}\n`;
      }
      return `${TOKEN}\n`;
    };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
    return (JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>)['idempotency_key'];
  };
  assert.equal(await keyWith(ENV, 'ab12'), `BULLPEN-31-${HEAD}-ab12`);
  assert.equal(await keyWith({ ...ENV, BULLPEN_SELF_DEPLOY_ATTEMPT: 'zz99' }, undefined), `BULLPEN-31-${HEAD}`);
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

test('a test failure or a reviewer block exits non-zero without submitting; BULLPEN-163: 5 for the change, 1 for a reviewer outage', async () => {
  const failing = makeFake({ testsPass: false });
  assert.equal(await runSelfDeploy(failing.deps), EXIT_CHANGE_REFUSED);
  assert.equal(failing.posts.length, 0);
  assert.match(failing.printed.join('\n'), /tests failed/);
  const blocking = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [{ severity: 'important', text: 'misses acceptance' }] }) }) });
  assert.equal(await runSelfDeploy(blocking.deps), EXIT_CHANGE_REFUSED);
  assert.equal(blocking.posts.length, 0);
  assert.match(blocking.printed.join('\n'), /reviewer important: misses acceptance/);
  const outage = makeFake();
  outage.deps.claude = async () => { throw new Error('API 529 overloaded'); };
  assert.equal(await runSelfDeploy(outage.deps), EXIT_FAIL);
  assert.equal(outage.posts.length, 0);
  assert.match(outage.printed.join('\n'), /the reviewer could not run/);
});

const reviewOf = (severity: string, text: string): string => JSON.stringify({ result: JSON.stringify({ findings: [{ severity, text }] }) });
const OBJECTED_ON = { ...ENV, BULLPEN_SELF_DEPLOY_OBJECTED: 'on' };

test('BULLPEN-142: with the flag on, an important-only block is submitted as objected and waits for Kevin', async () => {
  const fake = makeFake({ review: reviewOf('important', 'misses acceptance'), polls: [deployView('pending_approval')] });
  fake.deps.env = OBJECTED_ON;
  assert.equal(await runSelfDeploy(fake.deps), EXIT_AWAITING_APPROVAL);
  assert.equal(fake.posts.length, 1);
  const body = JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>;
  assert.equal(body['reviewer_verdict'], 'objected');
  assert.equal(body['reviewer_summary'], 'important: misses acceptance');
});

test('BULLPEN-142: with the flag on, a critical block or failing tests still refuse and submit nothing', async () => {
  const critical = makeFake({ review: reviewOf('critical', 'leaks a secret') });
  critical.deps.env = OBJECTED_ON;
  assert.equal(await runSelfDeploy(critical.deps), EXIT_CHANGE_REFUSED);
  assert.equal(critical.posts.length, 0);
  const failing = makeFake({ testsPass: false, review: reviewOf('important', 'misses acceptance') });
  failing.deps.env = OBJECTED_ON;
  assert.equal(await runSelfDeploy(failing.deps), EXIT_CHANGE_REFUSED);
  assert.equal(failing.posts.length, 0);
});

test('a Keg refusal exits non-zero with the code as the reason; BULLPEN-163: "not now" codes exit 4', async () => {
  const cases: Array<[string, number]> = [['self_deploy_frozen', EXIT_KEG_BUSY], ['self_deploy_rate_limited', EXIT_KEG_BUSY], ['self_deploy_in_flight', EXIT_KEG_BUSY], ['provenance_mismatch', EXIT_FAIL]];
  for (const [code, exit] of cases) {
    const fake = makeFake({ submit: { status: 409, payload: { error: 'refused', code } } });
    assert.equal(await runSelfDeploy(fake.deps), exit, code);
    assert.equal(fake.printed.at(-1), `self-deploy failed: keg refused: ${code}`);
  }
});

test('the diff base falls back to HEAD~1 when Keg has no succeeded self-deploy', async () => {
  const cases: FakeOptions[] = [
    { recent: { status: 404, payload: { error: 'Endpoint not found' } } },
    { recent: { status: 200, payload: { items: [] } } },
    { recent: { status: 200, payload: [{ state: 'succeeded', commit_sha: LIVE }] } },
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

test('polls every interval until succeeded, then exits 0 with Keg\'s release_id', async () => {
  const fake = makeFake({ polls: [deployView('building'), { error: 'keg restarting' }, deployView('watching'), SUCCEEDED_VIEW] });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(fake.pollUrls.length, 4);
  assert.ok(fake.sleeps.every((ms) => ms === POLL_INTERVAL_MS));
  assert.equal(JSON.parse(fake.printed.at(-1) ?? '{}').release_id, 'rel-42');
});

test('pending_approval exits 3 with the keg-stamper message', async () => {
  const fake = makeFake({ polls: [deployView('classified'), deployView('pending_approval')] });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_AWAITING_APPROVAL);
  assert.equal(fake.printed.at(-1), `self-deploy waiting for Kevin's approval (keg-stamper): ${DEPLOY_ID}`);
});

test('each terminal failure exits 1 with its state, code and reason', async () => {
  const cases = [
    { view: deployView('rejected'), expected: `self-deploy rejected: no reason given (${DEPLOY_ID})` },
    { view: deployView('rolled_back', { watch: { result: 'failed', reason: 'readyz 503 twice' } }), expected: `self-deploy rolled_back: readyz 503 twice (${DEPLOY_ID})` },
    { view: deployView('failed', { code: 'self_deploy_frozen' }), expected: `self-deploy failed: self_deploy_frozen (${DEPLOY_ID})` },
    { view: deployView('failed', { code: 'stale_base', error: 'live release moved' }), expected: `self-deploy failed: stale_base: live release moved (${DEPLOY_ID})` },
    { view: deployView('superseded'), expected: `self-deploy superseded: no reason given (${DEPLOY_ID})` },
  ];
  for (const { view, expected } of cases) {
    const fake = makeFake({ polls: [view] });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL, String(view['state']));
    assert.equal(fake.printed.at(-1), expected);
  }
});

test('still running after 15 minutes exits 1 naming the last state', async () => {
  const fake = makeFake({ polls: [deployView('deploying'), deployView('watching')] });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL);
  assert.equal(fake.printed.at(-1), `self-deploy still watching after 15 min: ${DEPLOY_ID}`);
  assert.equal(fake.sleeps.reduce((sum, ms) => sum + ms, 0), POLL_TIMEOUT_MS);
});

test('the self_deploy_id is recorded for the supervisor right after the 202, before any poll', async () => {
  const fake = makeFake();
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.deepEqual(fake.writes.map((w) => ({ path: w.path, record: JSON.parse(w.content), atPoll: w.atPoll })), [
    { path: '/run/self-deploy.json', record: { self_deploy_id: DEPLOY_ID, ticket: 'BULLPEN-31', commit_sha: HEAD }, atPoll: 0 },
  ]);
  const failing = makeFake();
  failing.deps.writeTextFile = async () => { throw new Error('EACCES'); };
  assert.equal(await runSelfDeploy(failing.deps), EXIT_OK, 'a failed record does not stop the wait');
  assert.ok(failing.printed.some((line) => line.includes('could not record the self_deploy_id: EACCES')));
});

const RELEASE_COMMIT = 'e'.repeat(40);
const FIRST_TICKET_COMMIT = '1'.repeat(40);
const SECOND_TICKET_COMMIT = '2'.repeat(40);
const OTHER_COMMIT = '3'.repeat(40);

function logRecord(sha: string, message: string): string {
  return `${sha}\x00${message}\n\x1e`;
}

function diffBaseOf(fake: Fake): string | undefined {
  return fake.gitCalls.find((args) => args[0] === 'diff')?.[1]?.replace(/\.\.HEAD$/, '');
}

test('the diff base is the commit on Keg\'s newest release when it records one', async () => {
  const fake = makeFake({ releases: { status: 200, payload: { items: [{ id: 'r2', commit: RELEASE_COMMIT }, { id: 'r1', commit: LIVE }] } } });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), RELEASE_COMMIT);
});

test('with no Keg base, the diff covers every recent commit naming the ticket', async () => {
  const log = [
    logRecord(HEAD, 'Review fixes (BULLPEN-31)'),
    logRecord(OTHER_COMMIT, 'Unrelated change (BULLPEN-310)'),
    logRecord(SECOND_TICKET_COMMIT, 'Brief self-deploys\n\nPart of BULLPEN-31.'),
    logRecord(FIRST_TICKET_COMMIT, 'Push health (BULLPEN-31)'),
    logRecord(LIVE, 'Earlier work (BULLPEN-3)'),
  ].join('');
  const fake = makeFake({ releases: { status: 200, payload: { items: [{ id: 'r1', commit: null }] } }, recent: { status: 200, payload: { items: [] } }, log });
  // The fake git returns the whole log for the range too, so the older tickets in it are named on purpose.
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-310,BULLPEN-3' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), `${FIRST_TICKET_COMMIT}~1`);
  const logArgs = fake.gitCalls.find((args) => args[0] === 'log') ?? [];
  assert.ok(logArgs.every((arg) => !arg.includes('\x00') && !arg.includes('\x1e')), 'git argv carries no raw control characters');
});

test('with no Keg base and no commit naming the ticket, the diff base is HEAD~1', async () => {
  const log = logRecord(HEAD, 'Something (BULLPEN-310)') + logRecord(OTHER_COMMIT, 'Other (XBULLPEN-31)');
  const fake = makeFake({ recent: { status: 200, payload: { items: [] } }, log });
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-310' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), FALLBACK_DIFF_BASE);
});

test('an unreadable releases list falls back to the newest succeeded self-deploy', async () => {
  const fake = makeFake();
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), LIVE);
});

test('a failing git log falls back to HEAD~1 instead of aborting', async () => {
  const fake = makeFake({ recent: { status: 200, payload: { items: [] } } });
  const fakeGit = fake.deps.git;
  fake.deps.git = async (args) => {
    if (args[0] === 'log' && args.includes('-n')) throw new Error('git log failed');
    return fakeGit(args);
  };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), FALLBACK_DIFF_BASE);
});

test('BULLPEN-56: the reviewed diff\'s size is recorded for Kevin\'s approval notice; an unreadable stat is left out', async () => {
  const fake = makeFake();
  const fakeGit = fake.deps.git;
  const shortstats: string[][] = [];
  fake.deps.git = async (args) => {
    if (args[1] !== '--shortstat') return fakeGit(args);
    shortstats.push(args);
    return ' 3 files changed, 120 insertions(+), 14 deletions(-)\n';
  };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  const record = JSON.parse(fake.writes[0]?.content ?? '{}') as Record<string, unknown>;
  assert.deepEqual(record['diff'], { files: 3, insertions: 120, deletions: 14 });
  assert.deepEqual(shortstats, [['diff', '--shortstat', `${LIVE}..HEAD`]], 'the same range the reviewer saw');
  const failing = makeFake();
  const failingGit = failing.deps.git;
  failing.deps.git = async (args) => { if (args[1] === '--shortstat') throw new Error('git failed'); return failingGit(args); };
  assert.equal(await runSelfDeploy(failing.deps), EXIT_OK);
  assert.equal((JSON.parse(failing.writes[0]?.content ?? '{}') as Record<string, unknown>)['diff'], undefined);
});

test('parseShortstat reads files, insertions and deletions', () => {
  assert.deepEqual(parseShortstat(' 1 file changed, 2 insertions(+)'), { files: 1, insertions: 2, deletions: 0 });
  assert.deepEqual(parseShortstat(' 2 files changed, 1 deletion(-)'), { files: 2, insertions: 0, deletions: 1 });
  assert.deepEqual(parseShortstat(''), { files: 0, insertions: 0, deletions: 0 });
  assert.equal(parseShortstat('+const x = 1;'), undefined);
});

const OTHER_TICKET_COMMIT = '4'.repeat(40);

test('BULLPEN-201: with two tickets merged back to back, a coordinator hands the release to the release job (exit 4, a note, no question), whose run names both and goes through', async () => {
  // BULLPEN-54, 1st refusal: no Keg base, so the diff was HEAD~1..HEAD, an unrelated later change (BULLPEN-90).
  const unrelatedLater = makeFake({ recent: { status: 200, payload: { items: [] } }, log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off unless BULLPEN_LIVE_CHECK=on') });
  // BULLPEN-54, 2nd refusal: the ticket's own commits are already live; only a later docs commit of another ticket remains.
  const nothingNew = makeFake({ log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-85: file the design doc') });
  for (const [label, fake, other] of [['unrelated later change', unrelatedLater, 'BULLPEN-90'], ['nothing new to ship', nothingNew, 'BULLPEN-85']] as const) {
    assert.equal(await runSelfDeploy(fake.deps), EXIT_KEG_BUSY, label);
    const printed = fake.printed.join('\n');
    assert.match(fake.printed.at(-1) ?? '', new RegExp(`^self-deploy handed to the release job: main also carries ${other}, not live yet: Bullpen's release job ships main as a whole`), label);
    assert.doesNotMatch(printed, /This release bundles|BULLPEN_SELF_DEPLOY_ALSO|release the earlier one first/, `${label}: no refusal and no question`);
    assert.ok(printed.includes(OTHER_TICKET_COMMIT.slice(0, 8)), `${label}: names the extra commit`);
    assert.deepEqual(fake.order, [], `${label}: no tests, reviewer or submit`);
  }
  // The release job names every ticket on main, so its run goes through and the reviewer sees each commit's ticket.
  const released = makeFake({ recent: { status: 200, payload: { items: [] } }, log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off') });
  released.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'bullpen-90' };
  assert.equal(await runSelfDeploy(released.deps), EXIT_OK);
  assert.match(released.reviewerPrompts[0] ?? '', new RegExp(`<commits>\\n${OTHER_TICKET_COMMIT.slice(0, 8)} \\[BULLPEN-90\\] BULLPEN-90: turn the live check off\\n</commits>`));
});

test('BULLPEN-201: a reviewer block whose every blocking finding names a ticket of the release prints those tickets for the release job', async () => {
  const finding = (severity: string, ticket?: string): Record<string, unknown> => ({ severity, text: 'misses acceptance', ...(ticket === undefined ? {} : { ticket }) });
  const cases: Array<[string, Array<Record<string, unknown>>, string | undefined]> = [
    ['one ticket blamed', [finding('important', 'bullpen-90'), finding('minor')], 'BULLPEN-90'],
    ['two tickets blamed', [finding('critical', 'BULLPEN-90'), finding('important', 'BULLPEN-31')], 'BULLPEN-90, BULLPEN-31'],
    ['a blocking finding names no ticket', [finding('important', 'BULLPEN-90'), finding('important')], undefined],
    ['a ticket outside the release', [finding('important', 'BULLPEN-7')], undefined],
  ];
  for (const [label, findings, blamed] of cases) {
    const fake = makeFake({ log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off'), review: JSON.stringify({ result: JSON.stringify({ findings }) }) });
    fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-90' };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_CHANGE_REFUSED, label);
    assert.equal(fake.printed.find((line) => line.startsWith(BLOCKED_TICKETS_PREFIX)), blamed === undefined ? undefined : `${BLOCKED_TICKETS_PREFIX}${blamed}`, label);
  }
});

test('BULLPEN-201: only the high-risk list or the reviewer\'s "needs Kevin" mark submits a passed release as objected for Kevin\'s tap', async () => {
  const diffOf = (path: string, added: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+${added}`;
  const cases: Array<[string, string, string, string]> = [
    ['an ordinary change', diffOf('src/messaging/brief.ts', 'const x = 1;'), PASSING_REVIEW, 'pass'],
    ['credential handling', diffOf('src/secrets.ts', 'const x = 1;'), PASSING_REVIEW, 'needs Kevin: credential handling: src/secrets.ts'],
    ['security core', diffOf('src/release/job.ts', 'const x = 1;'), PASSING_REVIEW, 'needs Kevin: security core: src/release/job.ts'],
    ['authority rules', diffOf('src/dispatch-authority.ts', 'const x = 1;'), PASSING_REVIEW, 'needs Kevin: authority and untrusted content'],
    ['a destructive migration', diffOf('src/store/db.ts', 'DROP TABLE runs;'), PASSING_REVIEW, 'needs Kevin: destructive data migration'],
    ['a schema change that adds', diffOf('src/store/db.ts', 'CREATE TABLE x (id TEXT);'), PASSING_REVIEW, 'pass'],
    ['a header-like added line cannot hide a drop', `${diffOf('src/store/db.ts', '++ b/src/other.ts')}\n+DROP TABLE runs;`, PASSING_REVIEW, 'needs Kevin: destructive data migration'],
    ['the reviewer marks it', diffOf('src/messaging/brief.ts', 'const x = 1;'), JSON.stringify({ result: JSON.stringify({ findings: [], needs_kevin: 'changes who may approve' }) }), 'needs Kevin: the reviewer: changes who may approve'],
  ];
  for (const [label, diff, review, expected] of cases) {
    const fake = makeFake({ diff, review });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, label);
    const body = JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>;
    if (expected === 'pass') {
      assert.equal(body['reviewer_verdict'], 'pass', label);
      continue;
    }
    assert.equal(body['reviewer_verdict'], 'objected', label);
    assert.ok(String(body['reviewer_summary']).startsWith(expected), `${label}: ${String(body['reviewer_summary'])}`);
  }
});

test('BULLPEN-109: Keg\'s base that is not an ancestor of HEAD is refused before the reviewer instead of reviewing HEAD~1', async () => {
  // BULLPEN-40: the reviewer was shown the wrong base.
  const fake = makeFake({ liveIsAncestor: false });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL);
  assert.match(fake.printed.join('\n'), new RegExp(`Keg classifies against its own base ${LIVE}, which is not an ancestor of HEAD`));
  assert.deepEqual(fake.order, []);
});

test('BULLPEN-109: only same-project ticket ids in a commit subject count, so SHA-256 and a longer number do not', () => {
  const cases: [string, string[]][] = [
    ['BULLPEN-82/83: two tickets', ['BULLPEN-82', 'BULLPEN-83']],
    ['Fix (BULLPEN-7)', ['BULLPEN-7']],
    ['use SHA-256 and UTF-8, not XBULLPEN-9', []],
    ['BULLPEN-310 is not BULLPEN-31 by prefix', ['BULLPEN-310', 'BULLPEN-31']],
  ];
  for (const [subject, expected] of cases) assert.deepEqual(ticketsNamedBy(subject, 'BULLPEN'), expected, subject);
});
