import assert from 'node:assert/strict';
import { flowOf } from '../history/flow.js';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { proposeStandingDirective, recordDirectDirective } from '../directives.js';
import { createHealthServer } from '../health.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { insertJob } from '../store/jobs.js';
import { upsertHold } from '../store/holds.js';
import { writeLiveOverride } from '../store/live-overrides.js';
import { liveOverrideStatus } from '../live-override-command.js';
import { endTransfer, recordRecommendation, reserveTransfer, setWaitingOn } from '../reroute/store.js';
import { Redactor } from '../store/redact.js';
import { recordWriteup } from '../store/writeups.js';
import type { UsageStatus } from '../usage/pacer.js';
import { applyLifecycle, planLifecycle } from '../audit/findings-lifecycle.js';
import { ApiRouter, RUNS_CACHE_MS } from './api.js';
import { statsReaderOrigin } from './stats-reader.js';
import { exchangeLoginToken, issueLoginToken } from './sessions.js';
import { recordReviewerBlock } from '../release/block-event.js';
import type { ApiDeps } from './api.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const NOW_MS = NOW.getTime();
const SECRET = 'sk-web-api-secret-value';
const OPEN_ROUTES = ['/api/events', '/api/runs', '/api/queue', '/api/directives', '/api/jobs', '/api/usage', '/api/model-stats', '/api/services', '/api/holds', '/api/overview', '/api/audit-findings'];
const USAGE: UsageStatus = { band: 'daytime', windows: [], pausedUntil: undefined, pauseReason: undefined, lastDecision: undefined, telemetry: { state: 'normal' as const, detail: '' } };
const CAPABILITY_FINGERPRINT = 'fp-1';
const API_CREDIT = { window: { key: '2026-12', from: '2026-12-18', to: '2027-01-17' }, spentUsd: 12.5, capUsd: 100 };

interface Harness {
  db: DatabaseSync;
  redactor: Redactor;
  base: string;
  cookie: string;
  setNow(at: Date): void;
  creditReads(): number;
}

function apiDeps(db: DatabaseSync, redactor: Redactor, now: () => Date, usage: UsageStatus, apiCredit: ApiDeps['apiCredit']): ApiDeps {
  return {
    db,
    redactor,
    now,
    activeRuns: () => [{ runId: 'run-active', project: 'alpha', ticket: 'ALPHA-1', directiveId: 0, status: 'running', server: 'jonas', startedAt: new Date(NOW_MS - 12 * 60_000).toISOString() }],
    usage: () => usage, apiCredit,
    liveSettings: () => liveOverrideStatus(db, { limits: { daytime: 2, sprint: 4 }, tz: 'America/Toronto', now, beckwithConfigured: false }),
    serviceKeys: ['alpha-svc', 'beta-svc', 'gamma-svc'],
    tz: 'America/Toronto',
    history: () => ({ generated_at: NOW.toISOString(), time_zone: 'UTC', days: [], weeks: [], flow: flowOf([], new Set(), new Date(NOW_MS)) }),
    capabilityFingerprint: () => CAPABILITY_FINGERPRINT,
    rerouteMode: 'shadow',
    statsReaderOrigin: statsReaderOrigin('https://bullpen.example.test'),
  };
}

async function withApi(run: (h: Harness) => Promise<void>, seed: (db: DatabaseSync, redactor: Redactor) => void = () => undefined, usage: UsageStatus = USAGE): Promise<void> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seed(db, redactor);
  let clock = NOW;
  const now = (): Date => clock;
  let creditReads = 0;
  const apiCredit = (): typeof API_CREDIT => { creditReads += 1; return API_CREDIT; };
  const web = { publicOrigin: '', allowClient: () => true, auth: { db, now }, api: new ApiRouter(apiDeps(db, redactor, now, usage, apiCredit)) };
  const server = createHealthServer({
    startedAt: NOW_MS,
    isDbOk: () => true,
    lastPollOkAt: () => undefined,
    lastSchedulerTickAt: () => undefined,
    now: () => NOW_MS,
    web,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  web.publicOrigin = `http://127.0.0.1:${port}`;
  try {
    const setNow = (at: Date): void => { clock = at; };
    const cookie = `bullpen_session=${exchangeLoginToken(db, issueLoginToken(db, NOW), NOW) ?? ''}`;
    await run({ db, redactor, base: web.publicOrigin, cookie, setNow, creditReads: () => creditReads });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function getJson(h: Harness, path: string, signedIn = false): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(`${h.base}${path}`, signedIn ? { headers: { cookie: h.cookie } } : {});
  const text = await res.text();
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text), headers: res.headers };
}

function eventIds(body: unknown): number[] {
  const events = (body as { events: { id: number }[] }).events;
  return events.map((event) => event.id);
}

function appendMany(db: DatabaseSync, redactor: Redactor, count: number): void {
  for (let index = 0; index < count; index += 1) appendEvent(db, redactor, { actor: 'bullpen', kind: 'notice', payload: { index } });
}

test('BULLPEN-89: each api route but the chat answers 200 JSON with no login', async () => {
  await withApi(async (h) => {
    for (const route of OPEN_ROUTES) {
      const open = await getJson(h, route);
      assert.equal(open.status, 200, route);
      assert.equal(open.headers.get('content-type'), 'application/json; charset=utf-8', route);
      assert.equal(open.headers.get('cache-control'), 'no-store', route);
      assert.equal(open.headers.get('x-content-type-options'), 'nosniff', route);
    }
  });
});

test('BULLPEN-640: only the Boardroom sibling may read across origins, and only the model stats', async () => {
  await withApi(async (h) => {
    for (const route of [...OPEN_ROUTES, '/api/chat', '/api/unknown']) {
      const res = await fetch(`${h.base}${route}`, { headers: { origin: 'https://other.example.test' } });
      const expected = route === '/api/model-stats' ? 'https://boardroom.example.test' : null;
      assert.equal(res.headers.get('access-control-allow-origin'), expected, route);
      assert.equal(res.headers.get('access-control-allow-credentials'), null, route);
    }
  });
});

test('BULLPEN-640: the reader is the public address with bullpen. replaced, else nobody', () => {
  const cases: [string, string | undefined][] = [
    ['https://bullpen.example.test', 'https://boardroom.example.test'],
    ['https://bullpen.example.test:8443', 'https://boardroom.example.test:8443'],
    ['https://example.test', undefined],
    ['https://my-bullpen.example.test', undefined],
    ['https://www.bullpen.example.test', undefined],
  ];
  for (const [publicUrl, expected] of cases) assert.equal(statsReaderOrigin(publicUrl), expected, publicUrl);
});

test('BULLPEN-89 (directive #23): the chat stays behind a login; the open page gets no chat at all', async () => {
  await withApi(async (h) => {
    const refused = await getJson(h, '/api/chat');
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, { error: 'login_required' });
    const forged = await fetch(`${h.base}/api/chat`, { headers: { cookie: `bullpen_session=${'a'.repeat(64)}` } });
    assert.equal(forged.status, 401, 'a forged session is no session');
    for (const signedIn of [false, true]) assert.equal(((await getJson(h, '/api/overview', signedIn)).body as Record<string, unknown>)['signed_in'], signedIn);
    for (const path of ['/api/events', '/api/events?after=0']) {
      const open = JSON.stringify((await getJson(h, path)).body);
      assert.doesNotMatch(open, /kevin-words|leon-words|leon-question|system-turn|kevin-answer/, path);
      assert.match(open, /run-started/, path);
    }
    const paged = (await getJson(h, '/api/events?after=0')).body as { lastId: number };
    assert.equal(paged.lastId, 6, 'paging still moves past the hidden rows');
    const signedIn = JSON.stringify((await getJson(h, '/api/events', true)).body);
    for (const words of ['kevin-words', 'leon-words', 'leon-question', 'system-turn', 'kevin-answer']) assert.match(signedIn, new RegExp(words), words);
    assert.equal((await getJson(h, '/api/chat', true)).status, 200);
    assert.equal((await getJson(h, '/api/history')).status, 401, 'BULLPEN-96: the shipped history is private');
    assert.equal((await getJson(h, '/api/history', true)).status, 200);
    assert.equal((await getJson(h, '/api/traces')).status, 401, 'BULLPEN-562: the release trace is private');
    assert.deepEqual((await getJson(h, '/api/traces', true)).body, { releases: [], loop: null });
  }, (db, redactor) => {
    appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'kevin-words' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'message', payload: { text: 'leon-words' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'leon-question' } });
    appendEvent(db, redactor, { actor: 'system', kind: 'message', payload: { text: 'system-turn' } });
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'run_start', payload: { runId: 'run-started' } });
    appendEvent(db, redactor, { actor: 'kevin', kind: 'ticket_decision', payload: { answer: 'kevin-answer' } });
  });
});

test('unknown api path is 404 and no method but GET is served', async () => {
  await withApi(async (h) => {
    assert.equal((await getJson(h, '/api/nope')).status, 404);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal((await fetch(`${h.base}/api/events`, { method })).status, 404, method);
    }
  });
});

test('history capped at 500 and paged by id', async () => {
  await withApi(async (h) => {
    const first = await getJson(h, '/api/events?after=0&limit=1000');
    const firstIds = eventIds(first.body);
    assert.equal(firstIds.length, 500);
    assert.equal(firstIds[0], 1);
    assert.equal(firstIds.at(-1), 500);
    assert.equal((first.body as { lastId: number }).lastId, 500);
    const second = eventIds((await getJson(h, '/api/events?after=500&limit=500')).body);
    assert.equal(second.length, 100);
    assert.equal(second[0], 501);
    assert.deepEqual(eventIds((await getJson(h, '/api/events?after=600')).body), []);
    const latest = eventIds((await getJson(h, '/api/events')).body);
    assert.equal(latest.length, 500);
    assert.equal(latest[0], 101);
    assert.equal(latest.at(-1), 600);
    assert.deepEqual(eventIds((await getJson(h, '/api/events?limit=2')).body), [599, 600]);
    assert.equal((await getJson(h, '/api/events?after=abc')).status, 400);
    assert.equal((await getJson(h, '/api/events?limit=-1')).status, 400);
    assert.equal((await getJson(h, '/api/chat?limit=1.5', true)).status, 400);
  }, (db, redactor) => appendMany(db, redactor, 600));
});

test('payloads are redacted before sending, even data stored before the secret was known', async () => {
  await withApi(async (h) => {
    h.redactor.register(SECRET);
    for (const route of ['/api/events', '/api/directives', '/api/jobs', '/api/chat', '/api/holds', '/api/audit-findings', '/api/capability']) {
      const res = await fetch(`${h.base}${route}`, { headers: { cookie: h.cookie } });
      const text = await res.text();
      assert.equal(text.includes(SECRET), false, route);
      assert.match(text, /\[redacted\]/, route);
    }
  }, (db) => {
    db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', ?)").run(NOW.toISOString(), JSON.stringify({ text: `token ${SECRET}` }));
    db.prepare("INSERT INTO directives (kind, text, created_at, active) VALUES ('direct', ?, ?, 1)").run(`use ${SECRET}`, NOW.toISOString());
    insertJob(db, { name: 'leaky', kind: 'heartbeat', schedule: 'every 10m', prompt: `call ${SECRET}`, delivery: 'none', active: true, directiveId: undefined });
    upsertHold(db, { ticket: 'ALPHA-2', reason: `waiting on ${SECRET}`, setBy: 'kevin', setAt: NOW.toISOString(), untilIso: undefined });
    seedAuditFinding(db, `leaks ${SECRET}`);
    seedCapability(db, 'ALPHA-3', `call ${SECRET}`);
  });
});

function seedCapability(db: DatabaseSync, ticket: string, evidence: string): void {
  const gaps = JSON.stringify([{ reason: 'needs_kevins_mac', evidence, route: 'handoff', owner: 'foreground_agent', remedy: 'hand it to his foreground agent' }]);
  db.prepare("INSERT INTO capability_verdicts (ticket, workbench_project, project, version, fingerprint, verdict, gaps, checked_at, changed_at) VALUES (?, 'alpha', 'alpha', 4, ?, 'unavailable', ?, ?, ?)")
    .run(ticket, CAPABILITY_FINGERPRINT, gaps, NOW.toISOString(), NOW.toISOString());
}

test('BULLPEN-203: /api/capability lists and details stored verdicts, read-only; BULLPEN-377: only with a session', async () => {
  await withApi(async (h) => {
    for (const query of ['', '?project=alpha', '?ticket=ALPHA-3', '?ticket=../x']) {
      const refused = await getJson(h, `/api/capability${query}`);
      assert.deepEqual([refused.status, refused.body], [401, { error: 'login_required' }], `BULLPEN-377: ${query}`);
    }
    const list = (await getJson(h, '/api/capability?project=alpha', true)).body as { scope: string; excludes: string[]; tickets: Array<Record<string, unknown>> };
    assert.equal(list.scope, 'capability');
    assert.deepEqual(list.excludes, ['dependencies', 'human_approvals', 'release_gates', 'temporary_capacity']);
    assert.deepEqual(list.tickets.map((row) => [row['ticket'], row['revision'], row['freshness'], row['verdict'], row['reason'], row['owner']]), [['ALPHA-3', 4, 'fresh', 'unavailable', 'needs_kevins_mac', 'foreground_agent']]);
    assert.match(JSON.stringify((await getJson(h, '/api/capability?ticket=alpha-3', true)).body), /on the Mac/);
    assert.deepEqual((await getJson(h, '/api/capability?ticket=ALPHA-9', true)).body, { scope: 'capability', excludes: list.excludes, fingerprint: CAPABILITY_FINGERPRINT, ticket: { ticket: 'ALPHA-9', verdict: 'unknown', reason: 'not_assessed' } });
    assert.equal((await getJson(h, '/api/capability?project=other', true)).body !== undefined, true);
    for (const bad of ['ticket=../x', 'project=a%20b']) assert.equal((await getJson(h, `/api/capability?${bad}`, true)).status, 400, bad);
  }, (db) => seedCapability(db, 'ALPHA-3', 'on the Mac'));
});

test('BULLPEN-288: /api/reroutes reports suggestions and transfers, with hold reasons and errors only behind a session', async () => {
  await withApi(async (h) => {
    const open = (await getJson(h, '/api/reroutes')).body as { mode: string; gate: { open: boolean }; report: Record<string, unknown>; transfers: Array<Record<string, unknown>> };
    assert.deepEqual([open.mode, open.gate.open, open.report['transfersFailed'], open.transfers[0]?.['state']], ['shadow', false, 1, 'failed']);
    assert.equal(JSON.stringify(open).includes('private reason'), false);
    const signed = JSON.stringify((await getJson(h, '/api/reroutes', true)).body);
    assert.match(signed, /private reason one[\s\S]*private reason two/);
  }, (db) => {
    const plan = { kind: 'route', agent: 'codex-mac' } as const;
    const { recommendation } = recordRecommendation(db, { ticket: 'ALPHA-3', workbenchProject: 'alpha', version: 1, textFingerprint: 'f', reasons: ['needs_bigger_model'], plan }, NOW);
    setWaitingOn(db, recommendation.id, 'private reason one');
    const transfer = reserveTransfer(db, recommendation, 'codex-mac', NOW);
    endTransfer(db, transfer?.id ?? 0, 'failed', 'private reason two', NOW);
  });
});

test('BULLPEN-397: a blocked release reason is read only with a session; the open page and a bad token get nothing', async () => {
  await withApi(async (h) => {
    const refused = await getJson(h, '/api/release-blocks');
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, { error: 'login_required' });
    assert.equal(JSON.stringify((await getJson(h, '/api/events?after=0')).body).includes('reviewer found a problem'), false, 'the open page never gets the reason');
    const forged = await fetch(`${h.base}/api/release-blocks`, { headers: { cookie: `bullpen_session=${'b'.repeat(64)}` } });
    assert.equal(forged.status, 401);
    const signed = (await getJson(h, '/api/release-blocks', true)).body as { blocks: Array<Record<string, unknown>> };
    assert.equal(signed.blocks.length, 1);
    assert.equal(signed.blocks[0]?.['blockReason'], 'reviewer found a problem in BULLPEN-326: the window checks the sensitive text');
    assert.deepEqual(signed.blocks[0]?.['blocked'], ['BULLPEN-326']);
  }, (db) => recordReviewerBlock(db, new Redactor(), 'bullpen', { release: 'rel-1', blocked: ['BULLPEN-326'], reason: 'reviewer found a problem in BULLPEN-326: the window checks the sensitive text', planHead: 'abc1234' }));
});

test('BULLPEN-397: blocks come newest first, and a malformed deploy payload is skipped, not a 500', async () => {
  await withApi(async (h) => {
    const blocks = (await getJson(h, '/api/release-blocks?limit=5', true)).body as { blocks: Array<Record<string, unknown>> };
    assert.deepEqual(blocks.blocks.map((block) => block['release']), ['rel-2', 'rel-1']);
    assert.equal((await getJson(h, '/api/release-blocks?limit=5', true)).status, 200);
  }, (db, redactor) => {
    recordReviewerBlock(db, redactor, 'bullpen', { release: 'rel-1', blocked: ['BULLPEN-1'], reason: 'first', planHead: 'a' });
    insertRawEvent(db, 'release', 'deploy', '{"stage":"release_reviewer_blocked","release":"broken"');
    recordReviewerBlock(db, redactor, 'bullpen', { release: 'rel-2', blocked: ['BULLPEN-2'], reason: 'second', planHead: 'b' });
  });
});

function seedAuditFinding(db: DatabaseSync, title: string): void {
  const event = String(db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'blocked', '{}')").run(NOW.toISOString()).lastInsertRowid);
  const plan = planLifecycle(db, {
    window: { cadence: 'weekly', start: '2026-12-12T06:00:00.000Z', end: NOW.toISOString() }, observedAt: NOW, fixes: [], waitingTickets: new Set(), unblockedTickets: new Set(), coverageComplete: true,
    findings: [{ title, category: 'failure', evidence: [{ kind: 'event', ref: event }], recommendation: 'fix it' }],
  });
  applyLifecycle(db, plan, 'DOC-7');
}

test('BULLPEN-262: /api/audit-findings gives counts and evidence links to all, and the model-written title only with a session', async () => {
  await withApi(async (h) => {
    const open = (await getJson(h, '/api/audit-findings')).body as { counts: Record<string, number>; findings: Array<Record<string, unknown>> };
    assert.deepEqual(open.counts, { new: 1, open: 0, waiting: 0, handled: 0, resolved: 0, reopened: 0 });
    const [found] = open.findings;
    assert.equal(found?.['title'], undefined);
    assert.deepEqual((found?.['evidence'] as Array<Record<string, unknown>>).map((item) => [item['docId'], item['role'], item['kind']]), [['DOC-7', 'observed', 'event']]);
    const signedIn = (await getJson(h, '/api/audit-findings', true)).body as typeof open;
    assert.equal(signedIn.findings[0]?.['title'], 'Kevin should look at this');
  }, (db) => seedAuditFinding(db, 'Kevin should look at this'));
});

test('BULLPEN-89: credential-shaped text no redactor knows is cut from the page, and the JSON stays valid', async () => {
  const unknownCredentials = [
    `sk-ant-oat01-${'A1b2'.repeat(6)}`,
    `ghp_${'a1B2'.repeat(9)}`,
    `github_pat_${'11ABC_'.repeat(5)}`,
    `hvs.${'CAESI'.repeat(6)}`,
    `Bearer ${'eyJhbGciOi'.repeat(3)}`,
    `/login?t=${'0f'.repeat(32)}`,
    `\nghp_${'c3D4'.repeat(9)}`,
    `\thvs.${'QWERT'.repeat(6)}`,
    `Bearer\n${'abcdEFGH'.repeat(3)}`,
    `api.telegram.org/bot123456789:${'aB3_x'.repeat(7)}`,
  ];
  await withApi(async (h) => {
    const res = await fetch(`${h.base}/api/chat`, { headers: { cookie: h.cookie } });
    const text = await res.text();
    const shown = (JSON.parse(text) as { events: { payload: { text: string } }[] }).events.map((event) => event.payload.text);
    assert.equal(shown.length, unknownCredentials.length);
    for (const [index, credential] of unknownCredentials.entries()) {
      const token = credential.split(/\s|\/bot|\?t=/).at(-1) ?? credential;
      assert.equal(text.includes(token), false, credential);
      assert.match(shown[index] ?? '', /\[redacted\]/, credential);
    }
  }, (db) => {
    for (const credential of unknownCredentials) {
      db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', ?)").run(NOW.toISOString(), JSON.stringify({ text: `here: ${credential}`, [credential]: 'as a key' }));
    }
  });
});

test('jobs omit the prompt of an unapproved prompt job and keep approved and built-in prompts', async () => {
  await withApi(async (h) => {
    const jobs = (await getJson(h, '/api/jobs')).body as Record<string, unknown>[];
    assert.doesNotMatch(JSON.stringify(jobs), /prompt text|"seed"/, 'no prompt without a session');
    const byName = new Map(((await getJson(h, '/api/jobs', true)).body as Record<string, unknown>[]).map((job) => [job['name'], job]));
    for (const name of ['pending-job', 'unrecorded-job']) {
      const unapproved = byName.get(name);
      assert.equal(unapproved?.['approved'], false, `BULLPEN-756: ${name}`);
      assert.equal(Object.hasOwn(unapproved ?? {}, 'prompt'), false, name);
    }
    assert.equal(JSON.stringify(jobs).includes('pending prompt text'), false);
    assert.equal(byName.get('approved-job')?.['prompt'], 'approved prompt text');
    assert.equal(byName.get('approved-job')?.['approved'], true);
    assert.equal(byName.get('builtin-beat')?.['prompt'], 'seed');
  }, (db, redactor) => {
    const pending = proposeStandingDirective(db, redactor, 'standing job');
    const approved = recordDirectDirective(db, redactor, 'approved job', { messageId: 1, text: 'approved job' });
    insertJob(db, { name: 'pending-job', kind: 'prompt', schedule: 'every 10m', prompt: 'pending prompt text', delivery: 'none', active: true, directiveId: pending.id });
    insertJob(db, { name: 'unrecorded-job', kind: 'prompt', schedule: 'every 10m', prompt: 'unrecorded prompt text', delivery: 'none', active: true, directiveId: undefined });
    insertJob(db, { name: 'approved-job', kind: 'prompt', schedule: 'every 10m', prompt: 'approved prompt text', delivery: 'none', active: true, directiveId: approved.id });
    insertJob(db, { name: 'builtin-beat', kind: 'heartbeat', schedule: 'every 10m', prompt: 'seed', delivery: 'none', active: true, directiveId: undefined });
  });
});

test('chat lists only Kevin and Leon message events, newest last, capped by limit', async () => {
  await withApi(async (h) => {
    const chat = (await getJson(h, '/api/chat', true)).body as { events: { actor: string; payload: { text: string } }[] };
    assert.deepEqual(chat.events.map((event) => `${event.actor}:${event.payload.text}`), ['kevin:hi', 'leon:hello', 'kevin:again']);
    const limited = (await getJson(h, '/api/chat?limit=1', true)).body as { events: { payload: { text: string } }[] };
    assert.deepEqual(limited.events.map((event) => event.payload.text), ['again']);
  }, (db, redactor) => {
    appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'hi' } });
    appendEvent(db, redactor, { actor: 'coord-1', kind: 'message', payload: { text: 'not chat' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'message', payload: { text: 'hello' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'error', payload: { text: 'not chat either' } });
    appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'again' } });
  });
});

test('runs lists active runs and the latest ended runs', async () => {
  await withApi(async (h) => {
    const runs = (await getJson(h, '/api/runs')).body as { active: { runId: string }[]; ended: { runId: string }[] };
    assert.deepEqual(runs.active.map((run) => run.runId), ['run-active']);
    assert.equal(runs.ended.length, 50);
    assert.equal(runs.ended[0]?.runId, 'run-59');
  }, (db) => {
    for (let index = 0; index < 60; index += 1) {
      const ended = new Date(NOW_MS - (60 - index) * 60_000).toISOString();
      db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'alpha', 'ALPHA-1', 0, 'done', ?, ?, 'done')")
        .run(`run-${index}`, ended, ended);
    }
  });
});

test('queue and services come from the stored heartbeat state', async () => {
  await withApi(async (h) => {
    const queue = (await getJson(h, '/api/queue')).body as { at: string; ready: { ticket: string }[]; stuck: string[] };
    assert.equal(queue.at, NOW.toISOString());
    assert.deepEqual(queue.ready.map((candidate) => candidate.ticket), ['ALPHA-3', 'PG-1']);
    assert.doesNotMatch(JSON.stringify(queue.ready[1]), /private-words/, 'BULLPEN-714: a prototype entry says nothing about why it waits');
    assert.deepEqual(queue.stuck, ['run-stuck']);
    const services = (await getJson(h, '/api/services')).body as { at: string; services: { service: string; status: string; consecutiveFailures: number }[] };
    assert.deepEqual(services.services, [
      { service: 'alpha-svc', status: 'ok', consecutiveFailures: 0 },
      { service: 'beta-svc', status: 'unhealthy', consecutiveFailures: 0 },
      { service: 'gamma-svc', status: 'check_failing', consecutiveFailures: 3 },
    ]);
  }, (db) => {
    const snapshot = {
      ready: [
        { project: 'alpha', ticket: 'ALPHA-3', title: 'Do it', priority: 1, directiveId: 0, verdict: 'admissible' },
        { project: 'proto-gut', ticket: 'PG-1', title: 'private-words', priority: 1, directiveId: 0, verdict: 'admissible', notStarted: 'private-words' },
      ],
      stuck: ['run-stuck'],
      endedBad: [],
      unhealthy: ['beta-svc'],
      failingChecks: ['keg:gamma-svc'],
      secretsDue: [],
    };
    const state = { snapshot, failures: { 'keg:gamma-svc': 3 }, endedBadSince: NOW.toISOString() };
    db.prepare('INSERT INTO heartbeat_state (id, snapshot, at) VALUES (1, ?, ?)').run(JSON.stringify(state), NOW.toISOString());
  });
});

test('queue and services report no state before the first heartbeat', async () => {
  await withApi(async (h) => {
    const queue = (await getJson(h, '/api/queue')).body as { at: string | null; ready: unknown[] };
    assert.equal(queue.at, null);
    assert.deepEqual(queue.ready, []);
    const services = (await getJson(h, '/api/services')).body as { services: { status: string }[] };
    assert.deepEqual(services.services.map((service) => service.status), ['unknown', 'unknown', 'unknown']);
  });
});

test('usage and holds come from the pacer status and active holds (BULLPEN-171, BULLPEN-428)', async () => {
  await withApi(async (h) => {
    await getJson(h, '/api/overview');
    assert.equal(h.creditReads(), 0);
    const usage = (await getJson(h, '/api/usage')).body as Record<string, unknown>;
    const { liveSettings, ...rest } = usage;
    assert.match(String(liveSettings), /^Sprint mode is on \(set by kevin \d{4}-\d{2}-\d{2} .+\)\. Run limit is 7 \(set by kevin .+\)\. Automatic starts are running\./);
    assert.deepEqual(rest, { band: 'daytime', windows: [], telemetry: { state: 'normal', detail: '' }, apiCredit: API_CREDIT, chatgpt: { limits: null, weeks: [] }, claudeUsage: [], claudeUsageBySource: [], leonUsageByCause: [] });
    const holds = (await getJson(h, '/api/holds')).body as { ticket: string }[];
    assert.deepEqual(holds.map((hold) => hold.ticket), ['ALPHA-5']);
  }, (db) => {
    upsertHold(db, { ticket: 'ALPHA-5', reason: 'wait', setBy: 'kevin', setAt: NOW.toISOString(), untilIso: undefined });
    writeLiveOverride(db, 'sprint', { value: 1, setBy: 'kevin', setAt: NOW });
    writeLiveOverride(db, 'run_limit', { value: 7, setBy: 'kevin', setAt: NOW });
    upsertHold(db, { ticket: 'ALPHA-6', reason: 'old', setBy: 'leon', setAt: NOW.toISOString(), untilIso: '2026-01-01T00:00:00Z' });
  });
});

test('a failing route answers 500 and logs an error event', async () => {
  await withApi(async (h) => {
    const res = await getJson(h, '/api/queue');
    assert.equal(res.status, 500);
    const logged = h.db.prepare("SELECT payload FROM events WHERE kind = 'error'").all();
    assert.equal(logged.length, 1);
    assert.match(String(logged[0]?.['payload']), /web_api/);
  }, (db) => {
    db.prepare("INSERT INTO heartbeat_state (id, snapshot, at) VALUES (1, 'not json', ?)").run(NOW.toISOString());
  });
});

function insertRawEvent(db: DatabaseSync, actor: string, kind: string, payload: string): void {
  db.prepare('INSERT INTO events (ts, actor, kind, payload) VALUES (?, ?, ?, ?)').run(NOW.toISOString(), actor, kind, payload);
}

test('a corrupt event row is skipped, not a 500, and paging moves past it', async () => {
  await withApi(async (h) => {
    const latest = await getJson(h, '/api/events', true);
    assert.equal(latest.status, 200);
    assert.deepEqual(eventIds(latest.body), [1, 3]);
    assert.equal((latest.body as { lastId: number }).lastId, 3);
    const paged = await getJson(h, '/api/events?after=1&limit=1', true);
    assert.deepEqual(eventIds(paged.body), []);
    assert.equal((paged.body as { lastId: number }).lastId, 2, 'lastId moves past the corrupt row');
    const chat = await getJson(h, '/api/chat', true);
    assert.equal(chat.status, 200);
    assert.deepEqual((chat.body as { events: { id: number }[] }).events.map((event) => event.id), [1, 3]);
  }, (db) => {
    insertRawEvent(db, 'kevin', 'message', JSON.stringify({ text: 'one' }));
    insertRawEvent(db, 'kevin', 'message', '{not json');
    insertRawEvent(db, 'leon', 'message', JSON.stringify({ text: 'three' }));
  });
});

test('chat and events responses are cut at 1 MB with truncated: true', async () => {
  const big = 'x'.repeat(400_000);
  await withApi(async (h) => {
    const chat = (await getJson(h, '/api/chat', true)).body as { events: { id: number }[]; truncated: boolean };
    assert.deepEqual(chat.events.map((event) => event.id), [2, 3], 'the newest rows are kept');
    assert.equal(chat.truncated, true);
    const forward = (await getJson(h, '/api/events?after=0', true)).body as { events: { id: number }[]; lastId: number; truncated: boolean };
    assert.deepEqual(forward.events.map((event) => event.id), [1, 2], 'paging forward keeps the oldest rows');
    assert.equal(forward.lastId, 2);
    assert.equal(forward.truncated, true);
    const small = (await getJson(h, '/api/events?after=0&limit=1', true)).body as { truncated: boolean };
    assert.equal(small.truncated, false);
  }, (db, redactor) => {
    for (let index = 0; index < 3; index += 1) appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: big } });
  });
});

test('runs are cached for 5 s', async () => {
  await withApi(async (h) => {
    const first = (await getJson(h, '/api/runs')).body as { ended: unknown[] };
    assert.equal(first.ended.length, 0);
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('r1', 'alpha', 'ALPHA-1', 0, 'done', ?, ?, 'done')")
      .run(NOW.toISOString(), NOW.toISOString());
    h.setNow(new Date(NOW_MS + RUNS_CACHE_MS - 1));
    assert.equal(((await getJson(h, '/api/runs')).body as { ended: unknown[] }).ended.length, 0);
    h.setNow(new Date(NOW_MS + RUNS_CACHE_MS));
    assert.equal(((await getJson(h, '/api/runs')).body as { ended: unknown[] }).ended.length, 1);
  });
});

test('an unapproved standing directive is shown and marked untrusted', async () => {
  await withApi(async (h) => {
    assert.doesNotMatch(JSON.stringify((await getJson(h, '/api/directives')).body), /proposed rule|kevin asked/);
    const directives = (await getJson(h, '/api/directives', true)).body as { text: string; untrusted: boolean }[];
    const byText = new Map(directives.map((directive) => [directive.text, directive.untrusted]));
    assert.equal(byText.get('proposed rule'), true);
    assert.equal(byText.get('kevin asked'), false);
  }, (db, redactor) => {
    proposeStandingDirective(db, redactor, 'proposed rule');
    recordDirectDirective(db, redactor, 'kevin asked', { messageId: 2, text: 'kevin asked' });
  });
});

test('release fix: without a session only listed event kinds and fields are served; chat-derived text needs a login', async () => {
  await withApi(async (h) => {
    for (const path of ['/api/events', '/api/holds', '/api/queue', '/api/runs']) {
      const open = JSON.stringify((await getJson(h, path)).body);
      assert.doesNotMatch(open, /chat-/, path);
    }
    const open = JSON.stringify((await getJson(h, '/api/events')).body);
    assert.match(open, /"action":"blocked"/, 'the triage action itself is public');
    assert.match(open, /a\.test\/BULLPEN-739/, 'the rest of a command stays public');
    const signedIn = JSON.stringify([(await getJson(h, '/api/events', true)).body, (await getJson(h, '/api/holds', true)).body]);
    for (const words of ['chat-reply', 'chat-steer', 'chat-question', 'chat-novel', 'chat-field', 'chat-hold', 'chat-command']) assert.match(signedIn, new RegExp(words), words);
  }, (db, redactor) => {
    appendEvent(db, redactor, { actor: 'prototype-replies', kind: 'prototype_reply', payload: { prototype: 'gut', text: 'chat-reply' } });
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'answer', payload: { runId: 'r1', text: 'From Leon: chat-steer' } });
    appendEvent(db, redactor, { actor: 'triage', kind: 'triage', payload: { action: 'blocked', question: 'chat-question', recommended: { option: 'chat-question', reason: 'Reason.' }, options: ['chat-question'] } });
    db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'brand_new_kind', ?)").run(NOW.toISOString(), '{"text":"chat-novel"}');
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'run_start', payload: { runId: 'r1', words: 'chat-field' } });
    appendEvent(db, redactor, { actor: 'coord-1', kind: 'commit', project: 'proto-gut', payload: { command: 'git commit -m chat-command' } });
    appendEvent(db, redactor, { actor: 'coord-1', kind: 'tool_use', project: 'alpha', payload: { command: 'curl -u admin:chat-login https://app:chat-url@a.test/BULLPEN-739' } });
    upsertHold(db, { ticket: 'ALPHA-1', reason: 'chat-hold', setBy: 'leon', setAt: NOW.toISOString(), untilIso: undefined });
  });
});

const AGENT_ONLY_WORDS = /run-|ALPHA-|BETA-|GAMMA-|\bdispatch\b|run_start|model_choice|claim|payload|[{}]/;

function shownWords(body: unknown): string {
  const words: string[] = [];
  const walk = (value: unknown, key: string): void => {
    if (typeof value === 'string' && key !== 'link') words.push(value);
    else if (typeof value === 'object' && value !== null) for (const [name, inner] of Object.entries(value)) walk(inner, name);
  };
  walk(body, '');
  return words.join('\n');
}

test('BULLPEN-125: the overview tells Kevin what is running, done today, waiting and stuck in plain words, in Toronto time', async () => {
  await withApi(async (h) => {
    const view = (await getJson(h, '/api/overview')).body as Record<string, unknown>;
    assert.deepEqual(view['now'], [{ project: 'alpha', line: 'making the camera go straight to what you click', since: 'started 12 min ago' }]);
    assert.deepEqual(view['done'], [{ project: 'alpha', text: 'The camera now goes straight to what you click.', link: 'https://alpha.example.com/', when: '1:30 PM' }, { project: 'alpha', text: 'The menu opens faster.', when: '1:20 PM' }], 'BULLPEN-662: a write-up is listed on the day its run ended done');
    assert.deepEqual(view['waiting'], [{ project: 'beta', line: 'Adding a dark mode', note: 'Kevin must approve the change in keg-stamper' }]);
    assert.deepEqual(view['stuck'], [{ project: 'gamma', line: 'Fixing the footer', note: 'the tests fail on the footer' }]);
    assert.equal(view['pacer'], 'Paused until 6:10 PM (Toronto time): 5-hour limit.');
    assert.doesNotMatch(shownWords(view), AGENT_ONLY_WORDS);
  }, (db, redactor) => {
    const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
    const insert = db.prepare('INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, plain_title) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)');
    insert.run('run-active', 'alpha', 'ALPHA-1', 'running', at(12), null, null, 'making the camera go straight to what you click');
    insert.run('run-done', 'alpha', 'ALPHA-0', 'done', at(60), at(30), 'done', 'Camera');
    insert.run('run-merged', 'alpha', 'ALPHA-8', 'done', at(31 * 60), at(40), 'done', 'Menu');
    insert.run('run-old', 'alpha', 'ALPHA-9', 'done', at(31 * 60), at(30 * 60), 'done', 'Old work');
    insert.run('run-wait', 'beta', 'BETA-1', 'blocked', at(50), at(40), 'blocked', 'Adding a dark mode');
    insert.run('run-stuck', 'gamma', 'GAMMA-1', 'blocked', at(50), at(45), 'blocked', 'Fixing the footer');
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'blocked', payload: { runId: 'run-wait', reason: 'Kevin must approve the change in keg-stamper\nDetails: job 123', cause: 'user_input' } });
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'blocked', payload: { runId: 'run-stuck', reason: 'the tests fail on the footer' } });
    recordWriteup(db, { runId: 'run-done', project: 'alpha', ticket: 'ALPHA-0', text: 'The camera now goes straight to what you click.', link: 'https://alpha.example.com/', codePrefixes: [], now: new Date(NOW_MS - 30 * 60_000) });
    recordWriteup(db, { runId: 'run-merged', project: 'alpha', ticket: 'ALPHA-8', text: 'The menu opens faster.', link: undefined, codePrefixes: [], now: new Date(NOW_MS - 30 * 3_600_000) });
    recordWriteup(db, { runId: 'run-old', project: 'alpha', ticket: 'ALPHA-9', text: 'Yesterday news.', link: undefined, codePrefixes: [], now: new Date(NOW_MS - 30 * 3_600_000) });
  }, { ...USAGE, pausedUntil: Date.parse('2026-12-03T23:10:00Z') / 1000, pauseReason: '5-hour limit' });
});

test('BULLPEN-684: the open events page gives each tool call its end by call id, with nothing beyond the time and result flags', async () => {
  const call = { callId: 'toolu_1', name: 'Bash', runId: 'run-1' };
  await withApi(async (h) => {
    const { events } = (await getJson(h, '/api/events')).body as { events: Array<{ kind: string; payload: Record<string, unknown> }> };
    assert.deepEqual(events.map(({ kind, payload }) => [kind, payload]), [
      ['tool_use', { ...call, command: 'npm test' }],
      ['tool_end', { ...call, finished: true, durationMs: 1_200, failed: true }],
      ['tool_end', { ...call, finished: false, durationMs: null, failed: null }],
    ]);
  }, (db, redactor) => {
    appendEvent(db, redactor, { actor: 'coord', kind: 'tool_use', payload: { ...call, command: 'npm test' } });
    appendEvent(db, redactor, { actor: 'coord', kind: 'tool_end', payload: { ...call, finished: true, durationMs: 1_200, failed: true, output: 'private' } });
    appendEvent(db, redactor, { actor: 'coord', kind: 'tool_end', payload: { ...call, finished: false, durationMs: null, failed: null } });
  });
});

test('BULLPEN-331: a reviewer block is one open event naming the blocked tickets, a short redacted reason and the plan head', async () => {
  const planHead = 'a1b2c3d4e5f67890abcdef1234567890abcdef12';
  const unknownToken = `ghp_${'a1B2'.repeat(9)}`;
  await withApi(async (h) => {
    const { events } = (await getJson(h, '/api/events')).body as { events: Array<{ payload: Record<string, unknown> }> };
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]?.payload, { stage: 'release_reviewer_blocked', release: 'rel-1', blocked: ['BULLPEN-1', 'BULLPEN-2'], planHead });
    const stored = JSON.stringify(h.db.prepare('SELECT payload FROM events').all());
    for (const secret of [SECRET, unknownToken]) assert.equal(stored.includes(secret), false, secret);
  }, (db, redactor) => {
    redactor.register(SECRET);
    const reason = `reviewer critical [BULLPEN-1]: the retry\nloop leaks ${SECRET} and ${unknownToken}\n${'npm ERR! line\n'.repeat(200)}`;
    recordReviewerBlock(db, redactor, 'bullpen', { release: 'rel-1', blocked: ['BULLPEN-1', 'BULLPEN-2'], reason, planHead });
  });
});
