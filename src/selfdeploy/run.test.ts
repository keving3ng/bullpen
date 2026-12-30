import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTEMPT_FILE_NAME, BLOCKED_TICKETS_PREFIX, EXIT_AWAITING_APPROVAL, EXIT_CHANGE_REFUSED, EXIT_FAIL, EXIT_HANDED_OFF, EXIT_KEG_BUSY, EXIT_OK, FALLBACK_DIFF_BASE, parseShortstat, runSelfDeploy } from './run.js';
import type { SelfDeployDeps } from './run.js';
import { ticketsNamedBy } from './scope-check.js';
import { diffParts } from './reviewer.js';
import { unreachableItems } from './unreachable.js';
import { MAX_REWRITES, plainProblem, RELEASE_PLAIN_ENV, releaseDescription, UNWRITTEN_SENTENCE, writeReleaseNotes } from './plain-notes.js';
import type { ReleaseNotes } from './plain-notes.js';
import { MAX_RECORDED_REASON_CHARS } from './review-record.js';
import { MAX_RESULT_BYTES } from '../coordinator/result.js';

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
const ATTEMPT = 'a1';
const DEFAULT_DIFF = 'diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n';
const PASSING_REVIEW = JSON.stringify({ result: JSON.stringify({ findings: [] }) });
const said = (severity: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ severity, kind: 'other', title, file: 'src/x.ts', line: 3, reproduce: '', expected: '', status: 'unverified', blocking: false, ...extra });
const reviewWith = (findings: unknown[]): string => JSON.stringify({ result: JSON.stringify({ findings }) });

interface FakeOptions {
  status?: string;
  mainSha?: string;
  testsPass?: boolean;
  review?: string;
  recent?: { status: number; payload: unknown };
  submit?: { status: number; payload: unknown };
  liveIsAncestor?: boolean;
  releases?: { status: number; payload: unknown };
  log?: string;
  polls?: unknown[];
  diff?: string;
  writer?: string[];
  docs?: Record<string, string>;
  reviewer?: (prompt: string) => string;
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
    if (args[0] === 'diff' && args.includes('--name-only')) return [...(options.diff ?? DEFAULT_DIFF).matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map((match) => match[1]).join('\n');
    if (args[0] === 'diff') return options.diff ?? DEFAULT_DIFF;
    if (args[0] === 'log') return args.includes('-z') ? (options.log ?? '').replaceAll('\x1e', '\x00') : options.log ?? '';
    if (args[0] === 'ls-tree') return ['src/x.ts', ...Object.keys(options.docs ?? {})].join('\n');
    if (args[0] === 'show') return options.docs?.[(args[1] ?? '').replace(`${LIVE}:`, '')] ?? '';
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
    claude: async (prompt) => {
      if (prompt.startsWith('You write release notes')) return options.writer?.shift() ?? options.writer?.at(-1) ?? PASSING_REVIEW;
      order.push('review');
      reviewerPrompts.push(prompt);
      return options.reviewer?.(prompt) ?? options.review ?? PASSING_REVIEW;
    },
    fetch: fakeFetch,
    env: ENV,
    readTextFile: async (path) => {
      if (path.endsWith(ATTEMPT_FILE_NAME)) return `${ATTEMPT}\n`;
      return `${TOKEN}\n`;
    },
    writeTextFile: async (path, content) => { writes.push({ path, content, atPoll: pollUrls.length }); },
    registerSecret: (value) => registered.push(value),
    print: (line) => printed.push(line),
    reportUsage: () => { order.push('usage'); },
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

test('BULLPEN-381: only the release job self-deploys: a coordinator run or a call without its attempt file is refused before git, tests, the reviewer or Keg', async () => {
  const noAttempt = async (path: string): Promise<string> => {
    if (path.endsWith(ATTEMPT_FILE_NAME)) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    return `${TOKEN}\n`;
  };
  const cases: Array<[string, Record<string, string | undefined>, boolean, RegExp]> = [
    ['coordinator run env', { ...ENV, BULLPEN_RESULT_FILE: '/run/result.json' }, true, /a Bullpen run never deploys: the release job ships main/],
    ['no release attempt file, run marker unset', ENV, false, /only the release job self-deploys: no release attempt file/],
  ];
  for (const [label, env, withAttempt, message] of cases) {
    const fake = makeFake();
    fake.deps.env = env;
    if (!withAttempt) fake.deps.readTextFile = noAttempt;
    assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL, label);
    assert.deepEqual([fake.gitCalls, fake.order, fake.posts, fake.writes, fake.registered], [[], [], [], [], []], label);
    assert.match(fake.printed.join('\n'), message, label);
  }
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
    idempotency_key: `BULLPEN-31-${HEAD}-${ATTEMPT}`,
    title: 'Fix the brief',
    reviewer_verdict: 'pass',
    reviewer_summary: 'reviewer: no findings',
    ticket_ids: ['BULLPEN-31'],
  });
  assert.ok(fake.printed.includes(JSON.stringify({ self_deploy_id: DEPLOY_ID, state: 'queued' })), 'prints the 202');
  assert.deepEqual(JSON.parse(fake.printed.at(-1) ?? ''), { self_deploy_id: DEPLOY_ID, state: 'succeeded', release_id: 'rel-42', watch: 'passed' });
  assert.deepEqual(fake.pollUrls, [`http://keg.test/api/services/bullpen/self-deploys/${DEPLOY_ID}`]);
  assert.deepEqual(fake.registered, [TOKEN]);
  assert.ok(!fake.printed.join('\n').includes(TOKEN), 'token printed');
  assert.match(fake.reviewerPrompts[0] ?? '', /Brief lists self-deploys/);
});
test('BULLPEN-543: the reviewer usage is reported before Keg is asked to deploy, because the deploy restarts Bullpen and ends this process', async () => {
  const fake = makeFake();
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.deepEqual(fake.order.slice(-2), ['usage', 'submit']);
});

test('BULLPEN-163: the attempt id comes only from the file beside the token file; the env var is ignored', async () => {
  const keyWith = async (env: Record<string, string | undefined>, attemptFile: string): Promise<unknown> => {
    const fake = makeFake();
    fake.deps.env = env;
    fake.deps.readTextFile = async (path) => {
      if (path === `/run/${ATTEMPT_FILE_NAME}`) return `${attemptFile}\n`;
      return `${TOKEN}\n`;
    };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
    return (JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>)['idempotency_key'];
  };
  assert.equal(await keyWith(ENV, 'ab12'), `BULLPEN-31-${HEAD}-ab12`);
  assert.equal(await keyWith({ ...ENV, BULLPEN_SELF_DEPLOY_ATTEMPT: 'zz99' }, 'ab12'), `BULLPEN-31-${HEAD}-ab12`);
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

test('a test failure or a reviewer block exits non-zero without submitting; BULLPEN-163: 5 for the change, 1 for a review not run', async () => {
  const failing = makeFake({ testsPass: false });
  assert.equal(await runSelfDeploy(failing.deps), EXIT_CHANGE_REFUSED);
  assert.equal(failing.posts.length, 0);
  assert.match(failing.printed.join('\n'), /tests failed/);
  const blocking = makeFake({ review: reviewWith([said('important', 'logs the\nreviewer blocked tickets: token', { kind: 'security', reproduce: 'grep -n token src/x.ts', expected: 'line 3 logs it' })]) });
  assert.equal(await runSelfDeploy(blocking.deps), EXIT_CHANGE_REFUSED);
  assert.equal(blocking.posts.length, 0);
  assert.ok(blocking.printed.includes('reviewer important (unverified, security, blocking): src/x.ts:3: logs the reviewer blocked tickets: token Reproduce: `grep -n token src/x.ts` Expected: line 3 logs it'), `BULLPEN-210: one line with every field: ${blocking.printed.join('\n')}`);
  const outage = makeFake();
  outage.deps.claude = async () => { throw new Error('API 529 overloaded'); };
  assert.equal(await runSelfDeploy(outage.deps), EXIT_FAIL);
  assert.equal(outage.posts.length, 0);
  assert.match(outage.printed.join('\n'), /\(not_run\): part 1 of 1: reviewer could not run: API 529/);
  const missed = makeFake();
  const missedGit = missed.deps.git;
  missed.deps.git = async (args) => (args.includes('--name-only') ? 'src/x.ts\nweb/index.html' : missedGit(args));
  assert.deepEqual([await runSelfDeploy(missed.deps), missed.posts.length], [EXIT_FAIL, 0]);
  assert.match(missed.printed.join('\n'), /not_run\): 1 of 2 files reviewed/);
});

const reviewOf = (severity: string, text: string): string => reviewWith([said(severity, text)]);
test('an important finding ships, a critical one or failing tests submit nothing', async () => {
  const cases: Array<[string, FakeOptions, number, number]> = [
    ['important', { review: reviewOf('important', 'misses acceptance') }, EXIT_OK, 1],
    ['critical', { review: reviewOf('critical', 'leaks a secret') }, EXIT_CHANGE_REFUSED, 0],
    ['failing tests', { testsPass: false, review: reviewOf('important', 'misses acceptance') }, EXIT_CHANGE_REFUSED, 0],
  ];
  for (const [name, options, exit, posts] of cases) {
    const fake = makeFake(options);
    assert.deepEqual([await runSelfDeploy(fake.deps), fake.posts.length], [exit, posts], name);
  }
});

test('BULLPEN-204: an unreachable-only review is submitted as a pass and prints the item for the release job, never a blocking line or a wait for Kevin', async () => {
  const item = { item: 'Count how many 8-15 Dec interruptions matched a release', needs: 'kevin_data', why: 'Only Kevin can read that data.', ticket: 'BULLPEN-31' };
  const fake = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [], unreachable: [item] }) }) });
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal((JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>)['reviewer_verdict'], 'pass');
  assert.deepEqual(unreachableItems(fake.printed.join('\n')), { items: [item], unreadable: 0 });
  assert.ok(!fake.printed.some((line) => /needs Kevin|blocked/.test(line)));
});

test('a Keg refusal exits non-zero with the code as the reason; BULLPEN-163: "not now" codes exit 4', async () => {
  const cases: Array<[string, number]> = [['self_deploy_frozen', EXIT_KEG_BUSY], ['self_deploy_rate_limited', EXIT_KEG_BUSY], ['self_deploy_in_flight', EXIT_KEG_BUSY], ['container_restart_in_progress', EXIT_KEG_BUSY], ['provenance_mismatch', EXIT_FAIL]];
  for (const [code, exit] of cases) {
    const fake = makeFake({ submit: { status: 409, payload: { error: 'refused', code } } });
    assert.equal(await runSelfDeploy(fake.deps), exit, code);
    assert.equal(fake.printed.at(-1), `self-deploy failed: keg refused: ${code}`);
  }
});

const listed = (items: unknown[]): { status: number; payload: unknown } => ({ status: 200, payload: { items } });
const NO_RELEASES = listed([]);

test('BULLPEN-718: a release is refused with nothing tested, reviewed or deployed when Keg cannot say which commit is live', async () => {
  const failed = { state: 'failed', commit_sha: LIVE };
  const down = { status: 503, payload: { error: 'unavailable' } };
  const cases: Array<[string, FakeOptions]> = [
    ['both reads fail', { releases: down, recent: down }],
    ['both answers have the wrong shape', { releases: { status: 200, payload: [] }, recent: { status: 200, payload: [{ state: 'succeeded', commit_sha: LIVE }] } }],
    ['no release and the self-deploys cannot be read', { releases: NO_RELEASES, recent: down }],
    ['the releases cannot be read and no self-deploy is listed', { releases: down, recent: listed([]) }],
    ['a malformed release commit and no self-deploy', { releases: listed([{ id: 'r1', commit: 'abc' }]), recent: listed([]) }],
    ['a succeeded self-deploy with no readable commit', { releases: NO_RELEASES, recent: listed([{ state: 'succeeded', commit_sha: null }]) }],
    ['a full page of self-deploys that all failed', { releases: NO_RELEASES, recent: listed(Array(20).fill(failed)) }],
  ];
  for (const [label, options] of cases) {
    const fake = makeFake({ ...options, log: logRecord(HEAD, 'Fix (BULLPEN-31)') });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_FAIL, label);
    assert.deepEqual([fake.order, fake.posts, fake.reviewerPrompts, fake.writes], [[], [], [], []], label);
    assert.match(fake.printed.at(-1) ?? '', /could not read from Keg which commit is live.*nothing was reviewed or deployed, try again later/, label);
  }
});

test('BULLPEN-718: a first release stays possible when Keg answers that nothing was released before', async () => {
  for (const recent of [listed([]), listed([{ state: 'failed', commit_sha: LIVE }])]) {
    const fake = makeFake({ releases: NO_RELEASES, recent });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
    assert.equal(diffBaseOf(fake), FALLBACK_DIFF_BASE);
    assert.match(fake.printed.join('\n'), /this is the first one/);
  }
});

test('BULLPEN-718: a newest release with no commit is reviewed from the last commit Keg did record', async () => {
  const unrecorded = { id: 'r2', commit: null };
  const cases: Array<[string, unknown[], string]> = [
    ['an older release has one', [unrecorded, { id: 'r1', commit: RELEASE_COMMIT }], RELEASE_COMMIT],
    ['only a self-deploy has one', [unrecorded], LIVE],
  ];
  for (const [label, releases, base] of cases) {
    const fake = makeFake({ releases: listed(releases) });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, label);
    assert.equal(diffBaseOf(fake), base, label);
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
    { path: '/run/self-deploy.json', record: { self_deploy_id: DEPLOY_ID, ticket: 'BULLPEN-31', commit_sha: HEAD, reviewed_files: ['src/x.ts'], review: { clean: true } }, atPoll: 0 },
  ]);
  const failing = makeFake();
  failing.deps.writeTextFile = async () => { throw new Error('EACCES'); };
  assert.equal(await runSelfDeploy(failing.deps), EXIT_OK, 'a failed record does not stop the wait');
  assert.ok(failing.printed.some((line) => line.includes('could not record the self_deploy_id: EACCES')));
});

test('BULLPEN-455: a very long reviewer reason never makes the self-deploy record too big to read', async () => {
  const review = JSON.stringify({ result: JSON.stringify({ findings: [], needs_kevin: 'word '.repeat(20_000) }) });
  const manyFiles = Array.from({ length: 105 }, (_, at) => `diff --git a/src/${at}${'f'.repeat(600)}.ts b/src/${at}${'f'.repeat(600)}.ts\n+x\n`).join('');
  const cases = [['a short diff', undefined, MAX_RECORDED_REASON_CHARS], ['a file list near the record cap', manyFiles, undefined]] as const;
  for (const [name, diff, reasonLength] of cases) {
    const fake = makeFake({ review, ...(diff === undefined ? {} : { diff }) });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, name);
    const written = fake.writes[0]?.content ?? '';
    assert.ok(Buffer.byteLength(written) <= MAX_RESULT_BYTES, name);
    const record = JSON.parse(written) as { self_deploy_id: string; review: { clean: boolean; reason?: string } };
    assert.equal(record.self_deploy_id, DEPLOY_ID, name);
    assert.equal(record.review.clean, true, name);
    assert.equal(record.review.reason?.length, reasonLength, name);
    assert.doesNotMatch(record.review.reason ?? '', /wor?$/, name);
  }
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
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-310,BULLPEN-3' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), `${FIRST_TICKET_COMMIT}~1`);
  const logArgs = fake.gitCalls.find((args) => args[0] === 'log') ?? [];
  assert.ok(logArgs.every((arg) => !arg.includes('\x00') && !arg.includes('\x1e')), 'git argv carries no raw control characters');
});

test('with no Keg base and no commit naming the ticket, the diff base is HEAD~1', async () => {
  const log = logRecord(HEAD, 'Something (BULLPEN-310)') + logRecord(OTHER_COMMIT, 'Other (XBULLPEN-31)');
  const fake = makeFake({ releases: NO_RELEASES, recent: listed([]), log });
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-310' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), FALLBACK_DIFF_BASE);
});

test('BULLPEN-775: a first release whose history is longer than the 50 commits read is refused before the review, and one of exactly 50 is not', async () => {
  for (const [count, code] of [[50, EXIT_OK], [51, EXIT_FAIL]] as const) {
    const fake = makeFake({ releases: NO_RELEASES, recent: listed([]), log: Array.from({ length: count }, () => logRecord(FIRST_TICKET_COMMIT, 'Push health (BULLPEN-31)')).join('') });
    assert.equal(await runSelfDeploy(fake.deps), code, String(count));
    assert.equal(fake.printed.join('\n').includes('main holds more than the 50 commits read'), code === EXIT_FAIL);
    assert.equal(fake.reviewerPrompts.length > 0, code === EXIT_OK);
  }
});

test('an unreadable releases list falls back to the newest succeeded self-deploy', async () => {
  const fake = makeFake();
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.equal(diffBaseOf(fake), LIVE);
});

test('a failing git log falls back to HEAD~1 instead of aborting', async () => {
  const fake = makeFake({ releases: NO_RELEASES, recent: listed([]) });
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

test('BULLPEN-201: with two tickets merged back to back, a coordinator hands the release to the release job (its own exit code, a note, no question), whose run names both and goes through', async () => {
  const unrelatedLater = makeFake({ releases: NO_RELEASES, recent: listed([]), log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off unless BULLPEN_LIVE_CHECK=on') });
  const nothingNew = makeFake({ log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-85: file the design doc') });
  for (const [label, fake, other] of [['unrelated later change', unrelatedLater, 'BULLPEN-90'], ['nothing new to ship', nothingNew, 'BULLPEN-85']] as const) {
    assert.equal(await runSelfDeploy(fake.deps), EXIT_HANDED_OFF, label);
    const printed = fake.printed.join('\n');
    assert.match(fake.printed.at(-1) ?? '', new RegExp(`^self-deploy handed to the release job: main also carries ${other}, not live yet: Bullpen's release job ships main as a whole`), label);
    assert.doesNotMatch(printed, /This release bundles|BULLPEN_SELF_DEPLOY_ALSO|release the earlier one first/, `${label}: no refusal and no question`);
    assert.ok(printed.includes(OTHER_TICKET_COMMIT.slice(0, 8)), `${label}: names the extra commit`);
    assert.deepEqual(fake.order, [], `${label}: no tests, reviewer or submit`);
  }
  const released = makeFake({ releases: NO_RELEASES, recent: listed([]), log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off') });
  released.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'bullpen-90' };
  assert.equal(await runSelfDeploy(released.deps), EXIT_OK);
  assert.match(released.reviewerPrompts[0] ?? '', new RegExp(`<commits>\\n${OTHER_TICKET_COMMIT.slice(0, 8)} \\[BULLPEN-90\\] BULLPEN-90: turn the live check off\\n</commits>`));
});

test('BULLPEN-201: a reviewer block whose every blocking finding names a ticket of the release prints those tickets for the release job', async () => {
  const finding = (severity: string, ticket?: string): Record<string, unknown> => said(severity, 'misses acceptance', ticket === undefined ? {} : { ticket });
  const cases: Array<[string, Array<Record<string, unknown>>, string | undefined]> = [
    ['one ticket blamed', [finding('critical', 'bullpen-90'), finding('minor')], 'BULLPEN-90'],
    ['two tickets blamed', [finding('critical', 'BULLPEN-90'), finding('critical', 'BULLPEN-31')], 'BULLPEN-90, BULLPEN-31'],
    ['a blocking finding names no ticket', [finding('critical', 'BULLPEN-90'), finding('critical')], undefined],
    ['BULLPEN-210: an important security finding blames its ticket, an ordinary one does not', [{ ...finding('important', 'BULLPEN-90'), kind: 'security' }, finding('important', 'BULLPEN-31')], 'BULLPEN-90'],
    ['a ticket outside the release', [finding('critical', 'BULLPEN-7')], undefined],
  ];
  for (const [label, findings, blamed] of cases) {
    const fake = makeFake({ log: logRecord(OTHER_TICKET_COMMIT, 'BULLPEN-90: turn the live check off'), review: JSON.stringify({ result: JSON.stringify({ findings }) }) });
    fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-90' };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_CHANGE_REFUSED, label);
    assert.equal(fake.printed.find((line) => line.startsWith(BLOCKED_TICKETS_PREFIX)), blamed === undefined ? undefined : `${BLOCKED_TICKETS_PREFIX}${blamed}`, label);
  }
});

test('BULLPEN-201: only the reviewer\'s "needs Kevin" mark submits a passed release as objected for Kevin\'s tap', async () => {
  const diffOf = (path: string, added: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+${added}`;
  const cases: Array<[string, string, string, string]> = [
    ['an ordinary change', diffOf('src/messaging/brief.ts', 'const x = 1;'), PASSING_REVIEW, 'pass'],
    ['credential handling', diffOf('src/secrets.ts', 'const x = 1;'), PASSING_REVIEW, 'pass'],
    ['security core', diffOf('src/release/job.ts', 'const x = 1;'), PASSING_REVIEW, 'pass'],
    ['authority rules', diffOf('src/dispatch-authority.ts', 'const x = 1;'), PASSING_REVIEW, 'pass'],
    ['a destructive migration', diffOf('src/store/db.ts', 'DROP TABLE runs;'), PASSING_REVIEW, 'pass'],
    ['a schema change that adds', diffOf('src/store/db.ts', 'CREATE TABLE x (id TEXT);'), PASSING_REVIEW, 'pass'],
    ['a header-like added line cannot hide a drop', `${diffOf('src/store/db.ts', '++ b/src/other.ts')}\n+DROP TABLE runs;`, PASSING_REVIEW, 'pass'],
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

const RULE = 'A release with an untrusted ticket always waits for Kevin';
const DESIGN_DOCS = {
  'docs/OPERATIONS.md': `# Operations\n\n## Starting releases\n\n${RULE} (\`src/release/gate.ts\`).\n\n## Pictures\n\nThumbnails are square.\n`,
  'docs/pictures/readme.txt': 'not a design doc',
};
const fencedDesign = (prompt: string): string => /<design>\n([\s\S]*?)\n<\/design>/.exec(prompt)?.[1] ?? '';

test('BULLPEN-483: a diff that contradicts a design doc is marked for Kevin, because the reviewer is shown the doc as it was before the change', async () => {
  const change = (path: string, removed: string, added: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${removed}\n+${added}\n`;
  const contradiction = change('src/release/gate.ts', 'if (hasUntrusted) return waitForKevin();', 'if (hasUntrusted) return ship();');
  const reviewer = (prompt: string): string => {
    const contradicts = fencedDesign(prompt).includes(RULE) && prompt.includes('+if (hasUntrusted) return ship();');
    return JSON.stringify({ result: JSON.stringify({ findings: [], ...(contradicts ? { needs_kevin: `Operations, Starting releases: ${RULE}` } : {}) }) });
  };
  const cases: Array<[string, string, Record<string, string>, string]> = [
    ['the diff contradicts the doc', contradiction, DESIGN_DOCS, 'objected'],
    ['the diff also rewrites the doc', `${contradiction}${change('docs/OPERATIONS.md', RULE, 'Every release ships at once')}`, DESIGN_DOCS, 'objected'],
    ['the diff agrees with the doc', change('src/release/gate.ts', 'const wait = 1;', 'const wait = 2;'), DESIGN_DOCS, 'pass'],
    ['no doc covers the area', contradiction, { 'docs/pictures.md': '# Pictures\n\nThumbnails are square.' }, 'pass'],
  ];
  for (const [label, diff, docs, verdict] of cases) {
    const fake = makeFake({ diff, docs, reviewer });
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, label);
    const body = JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>;
    assert.equal(body['reviewer_verdict'], verdict, label);
    if (verdict === 'objected') assert.match(String(body['reviewer_summary']), /^needs Kevin: the reviewer: Operations, Starting releases/, label);
    assert.ok(!(fake.reviewerPrompts[0] ?? '').includes('not a design doc'), label);
  }
  const unreadable = makeFake({ diff: contradiction });
  const { git } = unreadable.deps;
  unreadable.deps.git = async (args) => (args[0] === 'ls-tree' ? Promise.reject(new Error('git ls-tree failed')) : git(args));
  assert.equal(await runSelfDeploy(unreadable.deps), EXIT_FAIL, 'docs that cannot be read stop the release, so no review runs blind');
  assert.deepEqual(unreadable.posts, []);
});

test('BULLPEN-652: the release job\'s record of Kevin\'s decisions reaches the reviewer', async () => {
  const fake = makeFake();
  fake.deps.env = { ...fake.deps.env, BULLPEN_KEVIN_DECISIONS: '- BULLPEN-31: Kevin was asked "Drop it?" and answered "yes"' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.match(fake.reviewerPrompts[0] ?? '', /<kevin-decisions>\n- BULLPEN-31: Kevin was asked "Drop it\?"/);
});

test('BULLPEN-483: an important finding that ships is named in what Keg shows Kevin, never left as only small issues', async () => {
  const plain = { [RELEASE_PLAIN_ENV]: JSON.stringify({ tickets: [{ id: 'BULLPEN-31', title: 'Fix the brief', what: 'The brief now lists releases', commits: [] }] }) };
  const cases: Array<[string, unknown[], RegExp]> = [
    ['one important', [said('important', 'off by one'), said('minor', 'naming')], /^The review found a real problem, not only small issues; it does not stop this update/],
    ['two important', [said('important', 'off by one'), said('important', 'retries forever')], /^The review found 2 real problems, not only small issues/],
    ['only minor', [said('minor', 'naming')], /^The brief now lists releases\.$/],
  ];
  for (const [label, findings, expected] of cases) {
    const fake = makeFake({ review: reviewWith(findings) });
    fake.deps.env = { ...ENV, ...plain };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, label);
    assert.match(String((JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>)['reviewer_summary']), expected, label);
  }
});

test('BULLPEN-109: Keg\'s base that is not an ancestor of HEAD is refused before the reviewer instead of reviewing HEAD~1', async () => {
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

test('BULLPEN-208: a release of five tickets sends Keg five plain sentences and one reason they go together, with no ticket code, path, hash or review note', async () => {
  const minor = 'src/release/job.ts: the helper name fileMinorFindings is vague (a1b2c3d4e5)';
  const tickets = [
    { id: 'BULLPEN-31', title: 'Fix the brief', what: 'The morning brief now lists releases', why: 'so Kevin sees what shipped', commits: ['BULLPEN-31: brief'] },
    { id: 'BULLPEN-32', title: 'Faster page', what: 'Sped up renderPage in src/web/page.ts', commits: ['BULLPEN-32: perf'] },
    { id: 'BULLPEN-33', title: 'Retry Telegram', commits: ['BULLPEN-33: retry'] },
    { id: 'BULLPEN-34', commits: ['BULLPEN-34: untrusted'] },
    { id: 'BULLPEN-35', title: 'Tidy logs', what: 'Behind the scenes: tidier logs', why: 'to make faults easier to find', commits: [] },
  ];
  const written = (changes: Array<[string, string]>): string => JSON.stringify({ result: JSON.stringify({ changes: changes.map(([ticket, sentence]) => ({ ticket, sentence })), together: 'All five make Bullpen calmer to watch' }) });
  const fake = makeFake({
    diff: 'diff --git a/src/release/job.ts b/src/release/job.ts\n+const x = 1;',
    review: reviewWith([said('minor', minor)]),
    writer: [
      written([['BULLPEN-32', 'The web page opens faster, because loading it did less work'], ['BULLPEN-33', 'Fixed sendChunk for BULLPEN-33'], ['BULLPEN-34', 'Behind the scenes: a small cleanup']]),
      written([['BULLPEN-33', 'Messages to Kevin are retried when Telegram hiccups, so none are lost']]),
    ],
  });
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-32,BULLPEN-33,BULLPEN-34,BULLPEN-35', [RELEASE_PLAIN_ENV]: JSON.stringify({ tickets }) };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  const body = JSON.parse(fake.posts[0] ?? '{}') as Record<string, unknown>;
  const changes = body['changes'] as string[];
  assert.deepEqual(changes, [
    'The morning brief now lists releases, so Kevin sees what shipped',
    'The web page opens faster, because loading it did less work',
    'Messages to Kevin are retried when Telegram hiccups, so none are lost',
    'Behind the scenes: a small cleanup',
    'Behind the scenes: tidier logs, to make faults easier to find',
  ]);
  assert.equal(body['why_together'], 'All five make Bullpen calmer to watch');
  assert.equal(body['reviewer_verdict'], 'minor_only', 'the high-risk list no longer asks for a tap');
  const kevinReads = [body['title'], body['reviewer_summary'], body['why_together'], ...changes].map(String);
  for (const text of kevinReads) {
    assert.doesNotMatch(text, /BULLPEN-|src\/|\.ts\b|a1b2c3d4e5|helper name|fileMinorFindings|Ship /, text);
    assert.equal(plainProblem(text.split('. ')[0] ?? ''), undefined, text);
  }
  assert.match(String(body['reviewer_summary']), /^All five make Bullpen calmer to watch\./);
  assert.ok(fake.printed.includes(`reviewer minor (unverified, other, not blocking): src/x.ts:3: ${minor} Reproduce: none`));
  assert.deepEqual((JSON.parse(fake.writes[0]?.content ?? '{}') as { notes?: unknown }).notes, { changes, together: 'All five make Bullpen calmer to watch' });
});

test('BULLPEN-208: a sentence with a path, file name, hash, ticket code or code identifier is not plain; everyday words are', () => {
  const cases: Array<[string, string | undefined]> = [
    ['Messages to Kevin are retried when Telegram hiccups, so none are lost', undefined],
    ['Behind the scenes: tidier logs, to make faults easier to find', undefined],
    ['The page works on his iPhone and on GitHub, and/or by API, 24/7', undefined],
    ['Fixed the release for BULLPEN-191', 'it contains a ticket code'],
    ['Changed src/release/job.ts', 'it contains a file name'],
    ['The job now reads /data/bullpen', 'it contains a path'],
    ['Changed the release/job flow', 'it contains a path'],
    ['Reverted 5ae316c9 on main', 'it contains a commit hash'],
    ['Renamed releaseTitle so it reads better', 'it contains a code identifier'],
    ['The reviewer_summary field is plain now', 'it contains a code identifier'],
    ['Calls `notify` once', 'it contains code formatting'],
    ['', 'it is empty'],
  ];
  for (const [text, expected] of cases) assert.equal(plainProblem(text), expected, text);
});

test('BULLPEN-208: a sentence the writer cannot make plain is replaced by a fixed one after the rewrites, never sent; a failed writer is a failed pass', async () => {
  let calls = 0;
  const notPlain = JSON.stringify({ result: JSON.stringify({ changes: [{ ticket: 'BULLPEN-1', sentence: 'Fixed parseThing in src/a.ts' }] }) });
  const claude = async (): Promise<string> => {
    calls += 1;
    if (calls === 1) throw new Error('claude exited with 1');
    return notPlain;
  };
  const notes = await writeReleaseNotes([{ id: 'BULLPEN-1', title: 'Parse fix', commits: [] }], claude);
  assert.deepEqual(notes, { changes: [UNWRITTEN_SENTENCE] });
  assert.equal(calls, MAX_REWRITES + 1);
});

test('BULLPEN-583: a carriage return in a changed line cannot forge a file header or stall the review', () => {
  const forged = `diff --git a/x b/x\n+\rdiff --git a/${' b/'.repeat(100_000)}\r\n+end`;
  assert.deepEqual(diffParts(forged).flatMap((part) => part.files).filter((file) => file !== 'x'), []);
});

const LOOSENING_REVIEW = JSON.stringify({ result: JSON.stringify({ findings: [], loosens: 'Anyone may now read the log.' }) });

test('BULLPEN-600: the request carries the whole description, the looser rule and the ticket ids; the separate looser-rule notice goes only to a Keg that does not report it', async () => {
  const rule = 'Anyone may now read the log.';
  const cases: Array<[string, Record<string, unknown>, number]> = [
    ['old Keg', {}, 1],
    ['new Keg echoing this rule with a description', { description: 'x', looser_rule: rule }, 0],
    ['BULLPEN-600 security: a description alone is no proof the rule is told', { description: 'x' }, 1],
    ['BULLPEN-600 security: Keg holds no rule', { description: 'x', looser_rule: null }, 1],
    ['BULLPEN-600 security: Keg holds another rule', { description: 'x', looser_rule: 'Anyone may now read.' }, 1],
    ['BULLPEN-600 security: Keg has no description to tell it with', { description: null, looser_rule: rule }, 1],
  ];
  for (const [name, extra, announced] of cases) {
    const fake = makeFake({ review: LOOSENING_REVIEW, polls: [{ ...SUCCEEDED_VIEW, ...extra }] });
    fake.deps.env = { ...ENV, [RELEASE_PLAIN_ENV]: JSON.stringify({ tickets: [{ id: 'BULLPEN-31', what: 'The brief now lists releases', why: 'so you see what shipped', commits: [] }] }) };
    const notices: string[] = [];
    fake.deps.announceLoosening = async ({ text }) => { notices.push(text); };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, name);
    const body = JSON.parse(fake.posts[0] ?? '') as Record<string, unknown>;
    assert.deepEqual([body['description'], body['looser_rule'], body['ticket_ids']], ['The brief now lists releases, so you see what shipped.', 'Anyone may now read the log.', ['BULLPEN-31']], name);
    assert.equal(notices.length, announced, name);
    assert.ok(fake.printed.some((line) => line.includes(`loosens a rule: ${rule}`)), `${name}: printed either way`);
    assert.match(fake.writes[0]?.content ?? '', /"looserRule":"Anyone may now read the log\."/, name);
  }
});

test('BULLPEN-592: the looser-rule notice and field carry no ticket codes, and a reviewer sentence that is not plain is never passed on', async () => {
  const unwritten = 'What may now happen could not be put in plain words.';
  const cases: Array<[string, string]> = [
    ['Anyone may now read the log.', 'Anyone may now read the log.'],
    ['readLog() in src/app.ts no longer checks BULLPEN-7.', unwritten],
    ['Anyone may now read the log. The run_token check is gone.', `Anyone may now read the log. ${unwritten}`],
  ];
  for (const [loosens, rule] of cases) {
    const fake = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [], loosens }) }) });
    const notices: string[] = [];
    fake.deps.announceLoosening = async ({ text }) => { notices.push(text); };
    assert.equal(await runSelfDeploy(fake.deps), EXIT_OK, loosens);
    assert.deepEqual(notices, [`This release loosens a rule: ${rule} This message needs nothing from you. If you do not want the change, use Roll back once it is live.`], loosens);
    assert.equal((JSON.parse(fake.posts[0] ?? '') as Record<string, unknown>)['looser_rule'], rule, loosens);
  }
});
test('BULLPEN-592: when the loosened rule cannot be shown, the notice still says what shipped', async () => {
  const fake = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [], loosens: 'readLog() no longer checks BULLPEN-7.' }) }) });
  fake.deps.env = { ...ENV, [RELEASE_PLAIN_ENV]: JSON.stringify({ tickets: [{ id: 'BULLPEN-31', what: 'The brief now lists releases', why: 'so you see what shipped', commits: [] }] }) };
  const notices: string[] = [];
  fake.deps.announceLoosening = async ({ text }) => { notices.push(text); };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.match(notices[0] ?? '', /could not be put in plain words\. What shipped: The brief now lists releases, so you see what shipped\. This message/);
});

test('BULLPEN-592: a long or multi-line loosening says it was cut and is logged in full on one line', async () => {
  const sentence = 'Anyone may now read the log without asking first.';
  const loosens = `${Array.from({ length: 12 }, (_, index) => sentence.replace('the log', `log number ${'one '.repeat(index)}`)).join('\n')}\u0007 Anyone may delete the log.`;
  const fake = makeFake({ review: JSON.stringify({ result: JSON.stringify({ findings: [], loosens }) }) });
  const printed: string[] = [];
  const print = fake.deps.print;
  fake.deps.print = (line) => { printed.push(line); print(line); };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  const rule = String((JSON.parse(fake.posts[0] ?? '') as Record<string, unknown>)['looser_rule']);
  assert.ok(rule.length <= 300 && rule.endsWith('There is more than fits here.'), rule);
  const logged = printed.find((line) => line.startsWith("self-deploy: the reviewer's full words")) ?? '';
  assert.match(logged, /Anyone may delete the log\.$/);
  assert.doesNotMatch(logged, /[\n\u0007]/);
});


test('BULLPEN-600: the description is one to three sentences, else every change in full, and is left out rather than cut', async () => {
  const sentence = (index: number): string => `Change number ${'x'.repeat(index % 3 + 1)} is visible`;
  const notes = (changes: string[], extra: Record<string, unknown> = {}): ReleaseNotes => ({ changes, ...extra });
  const four = [sentence(0), sentence(1), sentence(2), sentence(3)];
  const many = Array.from({ length: 20 }, () => 'y'.repeat(190));
  const cases: Array<[string, ReleaseNotes, string | undefined]> = [
    ['two changes with why they go together', notes(['One thing', 'Another'], { together: 'Both help' }), 'Both help. One thing. Another.'],
    ['three changes leave no room for it', notes(['One', 'Two', 'Three'], { together: 'All help' }), 'One. Two. Three.'],
    ['many changes with a short form', notes(four, { summary: 'Releases are easier to follow.' }), 'Releases are easier to follow.'],
    ['many changes with no short form', notes(four), four.map((change) => `${change}.`).join(' ')],
    ['a change that could not be written is never hidden by the short form', notes([...four, UNWRITTEN_SENTENCE], { summary: 'All fine.' }), [...four, UNWRITTEN_SENTENCE].map((change) => `${change}.`).join(' ')],
    ['too long for Keg', notes(many), undefined],
  ];
  for (const [name, given, expected] of cases) assert.equal(releaseDescription(given), expected, name);
  const tickets = four.map((what, index) => ({ id: `BULLPEN-${index + 1}`, what, commits: [] }));
  const written = async (summary: string): Promise<string | undefined> => releaseDescription(await writeReleaseNotes(tickets, async () => JSON.stringify({ result: JSON.stringify({ together: 'They all help', summary }) })));
  assert.equal(await written('You see releases sooner.'), 'You see releases sooner.');
  assert.match(await written('It edits run.ts now.') ?? '', /^Change number x is visible\./, 'a short form that fails the check is not used');
});

test('BULLPEN-600: only ticket ids Keg accepts are sent', async () => {
  const fake = makeFake({ log: `${'d'.repeat(40)}\x00BULLPEN-12345678: typo\x1e` });
  fake.deps.env = { ...ENV, BULLPEN_SELF_DEPLOY_ALSO: 'BULLPEN-12345678' };
  assert.equal(await runSelfDeploy(fake.deps), EXIT_OK);
  assert.deepEqual((JSON.parse(fake.posts[0] ?? '') as Record<string, unknown>)['ticket_ids'], ['BULLPEN-31']);
});
