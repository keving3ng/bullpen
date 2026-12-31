import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from './app.js';
import type { App } from './app.js';
import { loadConfig } from './config.js';
import { DEFAULT_LIVE_OVERRIDE_DEPS, handleLiveOverrideCommand } from './live-override-command.js';
import { setDirectiveActive } from './directives.js';
import { openDatabase } from './store/db.js';
import { listJobs, markStarted } from './store/jobs.js';
import { appendEvent } from './store/events.js';
import { Redactor } from './store/redact.js';
import { recordReadings } from './usage/readings.js';

const OWNER = 123;
const STRANGER = 99;
const QUESTION = 'This ticket came from outside. Add it to the queue, or start it now?';
const OPTIONS = ['Add to the queue', 'Start now', 'Not now', 'Cancel it'];
const START_NOW = 1;
const PROJECTS = JSON.stringify([
  { name: 'sample-lib', workbench_project: 'lib', repo: 'https://git.example.test/owner/sample-lib.git', test_command: ['npm', 'test'], deploy: { kind: 'none' } },
]);
const TICKET = { project_id: 'lib', title: 'Tidy the parser', description: 'Split it.', acceptance: 'Tests pass.', version: 3, priority: 1, labels: [], created_by: 'human', created_by_authenticated: true };

interface Outside {
  fetch: typeof fetch;
  sent: string[];
  deliver: (update: Record<string, unknown>) => void;
}

const REPLY_DEADLINE_MS = 60_000;
const POLL_MS = 5;
const SETTLE_MS = 200;

async function waitForReply(replies: () => string[], expected: RegExp): Promise<void> {
  const deadline = Date.now() + REPLY_DEADLINE_MS;
  while (!replies().some((text) => expected.test(text))) {
    assert.ok(Date.now() < deadline, `no reply matching ${String(expected)}: ${JSON.stringify(replies())}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function settledRequests(asked: readonly string[], expected: number): Promise<void> {
  const deadline = Date.now() + REPLY_DEADLINE_MS;
  while (asked.length < expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function fakeOutside(): Outside {
  const sent: string[] = [];
  const updates: Record<string, unknown>[] = [];
  const statuses = new Map<string, string>();
  let wake = (): void => undefined;
  const nextUpdates = async (signal: AbortSignal | null | undefined): Promise<Response> => {
    if (updates.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    return json({ ok: true, result: updates.splice(0) });
  };
  const telegram = (method: string, init: RequestInit | undefined): Response | Promise<Response> => {
    if (method === 'getUpdates') return nextUpdates(init?.signal);
    if (method === 'sendMessage') sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text));
    return json({ ok: true, result: { message_id: 900 + sent.length } });
  };
  const vault = (path: string): Response => {
    if (path.endsWith('/login')) return json({ auth: { client_token: 'vault-session' } });
    const known = path.endsWith('/telegram-bot-token') || path.endsWith('/claude-oauth-token') || path.endsWith('/workbench-approve-token');
    return known ? json({ data: { data: { value: 'made-up-value-for-tests' } } }) : json({}, 404);
  };
  const workbench = (url: URL, method: string): Response => {
    if (url.pathname === '/api/projects') return json({ items: [{ id: 'lib', name: 'lib', status: 'active' }] });
    if (url.pathname === '/api/tasks') {
      const wanted = url.searchParams.get('status');
      const items = [...statuses].filter(([, status]) => wanted === 'active' || status === wanted).map(([id, status]) => ({ ...TICKET, id, status, version: 4 }));
      return json({ items });
    }
    const id = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname)?.[1];
    if (id === undefined) return json({}, url.pathname.endsWith('/comments') ? 200 : 404);
    if (method === 'PATCH') {
      statuses.set(id, 'ready');
      return json({ ...TICKET, id, status: 'ready', version: 4 });
    }
    if (statuses.has(id)) return json({ ...TICKET, id, status: 'ready', version: 4, labels: ['human-only'] });
    return json({ ...TICKET, id, status: 'blocked', blocker: { cause: 'user_input', reason: QUESTION } });
  };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'api.telegram.org') return telegram(url.pathname.split('/').at(-1) ?? '', init);
    if (url.hostname === 'bao.test') return vault(url.pathname);
    if (url.hostname === 'workbench.test') return workbench(url, init?.method ?? 'GET');
    return json({}, 404);
  };
  return { fetch: fetchFn, sent, deliver: (update) => { updates.push(update); wake(); } };
}

function markOneTicketRunning(db: DatabaseSync): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES ('run-1', 'sample-lib', 'LIB-9', 0, 'running', ?)").run(new Date().toISOString());
}

function askAboutOutsideTicket(db: DatabaseSync, ticket: string): number {
  return appendEvent(db, new Redactor(), {
    actor: 'triage', kind: 'triage', project: 'sample-lib', ticket,
    payload: { ticket, project: 'sample-lib', action: 'blocked', fields: ['status', 'blocker'], commented: true, version: 3, question: QUESTION, options: OPTIONS, provenance: true },
  });
}

test('BULLPEN-428: in the built app, Kevin\'s typed /runlimit sets the override and the next dispatch obeys it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  const loaded = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
    BULLPEN_DAYTIME_MAX_RUNS: '2', BULLPEN_SPRINT_MAX_RUNS: '2',
  }, PROJECTS);
  const config = { ...loaded, beckwithProjects: ['sample-lib'], agentBind: '127.0.0.1', agentSources: ['127.0.0.1'], agentPort: 0 };
  let app: App | undefined;
  let db: DatabaseSync | undefined;
  try {
    app = await buildApp(config, { fetch: outside.fetch, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    db = openDatabase(join(dataDir, 'bullpen.db'));
    db.exec('UPDATE jobs SET active = 0');
    appendEvent(db, new Redactor(), { actor: 'leon', kind: 'tool_use', payload: { name: 'list_queue', callId: 'cut-off' } });
    await app.start();
    const ended = db.prepare("SELECT payload FROM events WHERE kind = 'tool_end' AND actor = 'leon'").all().map((row) => JSON.parse(String(row['payload'])) as unknown);
    assert.deepEqual(ended, [{ callId: 'cut-off', name: 'list_queue', finished: false, durationMs: null, failed: null }], 'BULLPEN-684: a Leon call the restart cut off is unfinished');
    markOneTicketRunning(db);
    recordReadings(db, [{ window: 'five_hour', utilization: 0.01, resetsAt: undefined, status: 'allowed', observedAt: new Date().toISOString(), source: 'probe' }]);

    let updateId = 0;
    const replyTo = async (update: Record<string, unknown>, expected: RegExp): Promise<void> => {
      updateId += 1;
      const before = outside.sent.length;
      outside.deliver({ update_id: updateId, ...update });
      await waitForReply(() => outside.sent.slice(before), expected);
    };
    const type = (sender: number, text: string): Record<string, unknown> => ({ message: { message_id: updateId + 10, from: { id: sender }, chat: { type: 'private' }, text } });
    const tapStartNow = (ticket: string, opened: DatabaseSync): Record<string, unknown> => ({
      callback_query: { id: 'tap', from: { id: OWNER }, data: `triage:${askAboutOutsideTicket(opened, ticket)}:${START_NOW}`, message: { message_id: updateId + 10, chat: { type: 'private' } } },
    });

    await replyTo(tapStartNow('LIB-1', db), /^LIB-1 was not started now: human_only\./);
    updateId += 1;
    outside.deliver({ update_id: updateId, ...type(STRANGER, '/runlimit 16') });
    await replyTo(type(OWNER, '/runlimit'), /Run limit on Jonas is 2 \(auto\)\. Run limit on beckwith is 4 \(auto\)\. Beckwith takes runs only while sprint mode is on\. Automatic starts are running\.$/);
    await replyTo(type(OWNER, '/runlimit 1'), /Run limit on Jonas is 1 \(set by kevin /);
    await replyTo(tapStartNow('LIB-2', db), /^LIB-2 was not started now: repo_busy\./);
    await replyTo(type(OWNER, '/runlimit auto'), /Run limit on Jonas is 2 \(auto\)\. Run limit on beckwith is 4 \(auto\)\. Beckwith takes runs only while sprint mode is on\. Automatic starts are running\.$/);
    await replyTo(tapStartNow('LIB-3', db), /^LIB-3 was not started now: human_only\./);
    await replyTo({ callback_query: { id: 'tap', from: { id: OWNER }, data: 'hk:999:yes', message: { message_id: 999, chat: { type: 'private' } } } }, /^That button does not match any housekeeping list\./);
    await replyTo({ callback_query: { id: 'tap', from: { id: OWNER }, data: 'bra:BR-1:1', message: { message_id: 998, chat: { type: 'private' } } } }, /^That approval was not recorded/);
    assert.equal(listJobs(db, false).find((job) => job.name === 'housekeeping-merged-branches')?.schedule, 'days mon 10:00');
  } finally {
    db?.close();
    await app?.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BULLPEN-704, BULLPEN-777: the built app reads Workbench\'s change log and records a changed contract once it starts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  let eventReads = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/api/events') eventReads += 1;
    if (url.pathname === '/api/meta') return json({ contract: { hash: 'a'.repeat(64) } });
    return outside.fetch(input, init);
  };
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  let app: App | undefined;
  let db: DatabaseSync | undefined;
  try {
    app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    db = openDatabase(join(dataDir, 'bullpen.db'));
    db.exec('UPDATE jobs SET active = 0');
    await app.start();
    const deadline = Date.now() + REPLY_DEADLINE_MS;
    const contractErrors = db.prepare("SELECT 1 FROM events WHERE kind = 'error' AND json_extract(payload, '$.stage') = 'workbench_contract' AND json_extract(payload, '$.message') LIKE '%lists changed%'");
    while (eventReads === 0 || contractErrors.all().length === 0) {
      assert.ok(Date.now() < deadline, `change log reads: ${eventReads}, contract errors: ${contractErrors.all().length}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    db?.close();
    await app?.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BULLPEN-700: the built app sends its preflight results to Workbench when the triage job runs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  const posted: unknown[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/api/tasks') return json({ items: url.searchParams.get('status') === 'active' ? [{ ...TICKET, id: 'LIB-5', status: 'ready', version: 4 }] : [] });
    if (url.pathname === '/api/preflight') posted.push((JSON.parse(String(init?.body)) as { results: unknown }).results);
    return url.pathname === '/api/preflight' ? json({}) : outside.fetch(input, init);
  };
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  let app: App | undefined;
  try {
    app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    const db = openDatabase(join(dataDir, 'bullpen.db'));
    db.exec("UPDATE jobs SET active = 0 WHERE name <> 'backlog-triage'");
    recordReadings(db, [{ window: 'five_hour', utilization: 0.01, resetsAt: undefined, status: 'allowed', observedAt: new Date().toISOString(), source: 'probe' }]);
    db.close();
    await app.start();
    const deadline = Date.now() + REPLY_DEADLINE_MS;
    while (posted.length === 0) {
      assert.ok(Date.now() < deadline, 'no preflight result was sent');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.match(JSON.stringify(posted[0]), /"task_id":"LIB-5","task_version":4/);
  } finally {
    await app?.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BULLPEN-628: a picture cut off by a restart before it was filed is named to Kevin', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  const first = fakeOutside();
  const second = fakeOutside();
  let filing = false;
  let releaseFiling = (): void => undefined;
  const hung = new Promise<Response>((resolve) => { releaseFiling = () => resolve(json({}, 500)); });
  const stuck: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'workbench.test' || url.pathname !== '/api/tasks' || init?.method !== 'POST') return first.fetch(input, init);
    filing = true;
    return hung;
  };
  const boot = async (fetchFn: typeof fetch): Promise<App> => {
    const app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    await app.start();
    return app;
  };
  const apps: App[] = [];
  try {
    apps.push(await boot(stuck));
    first.deliver({ update_id: 1, message: { message_id: 11, from: { id: OWNER }, chat: { type: 'private' }, caption: 'sample-lib the header overlaps', photo: [{ file_id: 'p1' }] } });
    const deadline = Date.now() + REPLY_DEADLINE_MS;
    while (!filing) {
      assert.ok(Date.now() < deadline, 'the picture was never filed');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    apps.push(await boot(second.fetch));
    await waitForReply(() => second.sent, /I restarted before I finished answering:\n- "\(a picture\) sample-lib the header overlaps"/);
  } finally {
    releaseFiling();
    for (const app of apps) await app.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the built app runs a Workbench project the projects file does not list once it starts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'api.github.com') return json({ permissions: { push: true }, default_branch: 'main', full_name: 'owner/coffer' });
    if (url.hostname === 'bao.test' && url.pathname.endsWith('/github-token')) return json({ data: { data: { value: 'made-up-value-for-tests' } } });
    if (url.hostname === 'workbench.test' && url.pathname === '/api/projects') return json({ items: [{ id: 'coffer', name: 'coffer', status: 'active', repo_url: 'git@github.com:owner/coffer.git' }] });
    return outside.fetch(input, init);
  };
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  let app: App | undefined;
  try {
    app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    await app.start();
    assert.deepEqual(config.projects.map((project) => project.name), ['sample-lib', 'coffer']);
  } finally {
    await app?.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BULLPEN-639: the built app reads Boardroom\'s model settings when the variable or the Keg address names it', async () => {
  for (const [url, kegUrl, expected] of [[undefined, 'http://keg.test', 0], ['http://boardroom.test', 'http://keg.test', 1], [undefined, 'http://keg-config.test', 1]] as const) {
    const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
    const outside = fakeOutside();
    const asked: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.hostname !== 'boardroom.test') return outside.fetch(input, init);
      asked.push(target.pathname);
      return json({ revision: 0, models: {} });
    };
    const config = loadConfig({
      WORKBENCH_URL: 'http://workbench.test', KEG_URL: kegUrl, BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
      BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
      BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
      ...(url === undefined ? {} : { BULLPEN_BOARDROOM_URL: url }),
    }, PROJECTS);
    const app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
    try {
      const db = openDatabase(join(dataDir, 'bullpen.db'));
      db.exec('UPDATE jobs SET active = 0');
      db.close();
      await app.start();
      await settledRequests(asked, expected);
      assert.equal(asked.length, expected, `${String(url)} ${kegUrl}`);
    } finally {
      await app.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('BULLPEN-704: after a restart the built app starts the interrupted ticket and another ready one at once, without the timed heartbeat', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  const released: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'workbench.test') return outside.fetch(input, init);
    const items = ['LIB-1', 'LIB-2'].map((id) => ({ ...TICKET, id, status: 'ready' }));
    if (url.pathname === '/api/tasks') return json({ items });
    const [, id, action] = /^\/api\/tasks\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
    if (action === 'release' && id !== undefined) released.push(id);
    const item = action === undefined || action === 'release' ? items.find((ticket) => ticket.id === id) : undefined;
    return item === undefined ? outside.fetch(input, init) : json(item);
  };
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
    BULLPEN_DAYTIME_MAX_RUNS: '2', BULLPEN_SPRINT_MAX_RUNS: '2',
  }, PROJECTS);
  const app = await buildApp(config, { fetch: fetchFn, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
  const db = openDatabase(join(dataDir, 'bullpen.db'));
  try {
    db.exec('UPDATE jobs SET active = 0');
    db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('cut-off', 'sample-lib', 'LIB-1', 0, 'running', 'claim-token-for-tests', ?)").run(new Date().toISOString());
    recordReadings(db, [{ window: 'five_hour', utilization: 0.01, resetsAt: undefined, status: 'allowed', observedAt: new Date().toISOString(), source: 'probe' }]);
    await app.start();
    const dispatched = (): string[] => db.prepare("SELECT DISTINCT ticket FROM events WHERE kind = 'dispatch' ORDER BY ticket").all().map((row) => String(row['ticket']));
    const deadline = Date.now() + REPLY_DEADLINE_MS;
    while (dispatched().length < 2) {
      assert.ok(Date.now() < deadline, `only ${JSON.stringify(dispatched())} started: ${JSON.stringify(db.prepare('SELECT actor, kind, ticket, payload FROM events ORDER BY id').all())}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.deepEqual([dispatched(), released[0], db.prepare("SELECT outcome FROM runs WHERE id = 'cut-off'").get()?.['outcome']], [['LIB-1', 'LIB-2'], 'LIB-1', 'interrupted']);
  } finally {
    db.close();
    await app.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BULLPEN-736: the built app closes the slots a restart cut off without running them, and tells Kevin only about the one that owed a message', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const outside = fakeOutside();
  const config = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  const app = await buildApp(config, { fetch: outside.fetch, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
  const db = openDatabase(join(dataDir, 'bullpen.db'));
  try {
    db.exec('UPDATE jobs SET active = 0');
    const cutOff = listJobs(db, false).filter((job) => job.name === 'morning-brief' || job.name === 'overnight-kickoff');
    for (const job of cutOff) markStarted(db, job.id, new Date());
    await app.start();
    await waitForReply(() => outside.sent, /I restarted while the scheduled job "morning brief" was running/);
    assert.equal(outside.sent.filter((text) => text.includes('I restarted while')).length, 1);
    const runs = db.prepare("SELECT payload FROM events WHERE kind = 'job_run' ORDER BY id").all().map((row) => JSON.parse(String(row['payload'])) as unknown);
    assert.deepEqual(runs, [{ job: 'morning-brief', status: 'interrupted' }, { job: 'overnight-kickoff', status: 'interrupted' }]);
  } finally {
    db.close();
    await app.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

const HOUSEKEEPING_JOB = 'housekeeping-merged-branches';
const CHATGPT_JOB = 'chatgpt-leftover';

async function gatedJobOutcomes(pause: (db: DatabaseSync) => void): Promise<{ housekeeping: unknown; chatgpt: unknown }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-app-'));
  const loaded = loadConfig({
    WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
    BAO_SECRET_ID_FILE: '/unused', TELEGRAM_OWNER_ID: String(OWNER), BULLPEN_GIT_NAME: 'Test Committer', BULLPEN_GIT_EMAIL: 'committer@example.invalid',
    BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_DATA_DIR: dataDir, BULLPEN_HEALING: 'off', BULLPEN_CREDENTIAL_PROBE: 'off',
  }, PROJECTS);
  const config = { ...loaded, chatgptUsers: { codex: { uid: 1006, gid: 1006 }, git: { uid: 1007, gid: 1007 } } };
  const app = await buildApp(config, { fetch: fakeOutside().fetch, readSecretId: async () => 'secret-id', processEnv: { PATH: '/nonexistent', HOME: dataDir }, port: 0 });
  const db = openDatabase(join(dataDir, 'bullpen.db'));
  try {
    db.prepare("UPDATE jobs SET active = name IN (?, ?), schedule = 'every 30m'").run(HOUSEKEEPING_JOB, CHATGPT_JOB);
    pause(db);
    await app.start();
    const statusOf = (name: string): string | undefined => listJobs(db, true).find((job) => job.name === name)?.lastStatus;
    const deadline = Date.now() + REPLY_DEADLINE_MS;
    while (statusOf(HOUSEKEEPING_JOB) === undefined || statusOf(CHATGPT_JOB) === undefined) {
      assert.ok(Date.now() < deadline, `housekeeping: ${String(statusOf(HOUSEKEEPING_JOB))}, ChatGPT: ${String(statusOf(CHATGPT_JOB))}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const skipReason = (name: string): unknown => db.prepare("SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE kind = 'job_skipped' AND json_extract(payload, '$.job') = ?").get(name)?.['reason'];
    return {
      housekeeping: statusOf(HOUSEKEEPING_JOB) === 'ok' ? 'ran' : skipReason(HOUSEKEEPING_JOB),
      chatgpt: existsSync(join(dataDir, 'codex')) ? 'ran' : skipReason(CHATGPT_JOB),
    };
  } finally {
    db.close();
    await app.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('BULLPEN-822: the built app\'s own pause gates stop the housekeeping and ChatGPT jobs, and let both run when nothing is paused', async () => {
  assert.deepEqual(await gatedJobOutcomes(() => undefined), { housekeeping: 'ran', chatgpt: 'ran' }, 'nothing paused');
  const revoked = await gatedJobOutcomes((db) => setDirectiveActive(db, 0, false));
  assert.equal(revoked.housekeeping, 'autonomy_paused', 'directive 0 revoked');
  const paused = await gatedJobOutcomes((db) => void handleLiveOverrideCommand(db, new Redactor(), '/pause', DEFAULT_LIVE_OVERRIDE_DEPS));
  assert.equal(paused.chatgpt, 'starts are paused', 'starts paused');
});
