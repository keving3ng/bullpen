import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { sleep } from '../../async.js';
import { linuxOnly } from '../../linux-only.js';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import { CONTRACT_VERSION } from './contract.js';
import type { Job } from './contract.js';
import { createAgentIntake } from './intake.js';
import type { AgentIntake } from './intake.js';

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
const IMAGE = `sha256:${'a'.repeat(64)}`;
const ONE = 'launcher-one-token';
const TWO = 'launcher-two-token';
const SECRET = 'registered "secret" value';
const AGENT = fileURLToPath(new URL('./agent.js', import.meta.url));
const API_KEY = 'job "api" key value';
const PEM = 'first secret line\nsecond secret line';
const JOB: Job = { command: 'true', args: [], prompt: '', env: {}, secretEnv: {} };

interface Harness {
  db: DatabaseSync;
  intake: AgentIntake;
  server: Server;
  url: string;
}

interface Reply {
  status: number;
  body: { contractVersion: number; state?: string; ackedThrough?: number; run?: { runId: string; runToken: string; imageDigest: string } | null; runToken?: string; job?: Job };
}

async function start(t: TestContext): Promise<Harness> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const launcherTokens = new Map([['jonas', ONE], ['two', TWO]]);
  const intake = createAgentIntake({ db, redactor, launcherTokens, now: () => new Date(0) });
  const server = createServer((request, response) => intake.handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { db, intake, server, url: `http://127.0.0.1:${address.port}` };
}

async function call(h: Harness, path: string, token: string | undefined, body?: object | string): Promise<Reply> {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const init: RequestInit = { method: body === undefined ? 'GET' : 'POST', headers };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify({ contractVersion: CONTRACT_VERSION, ...body });
  const response = await fetch(`${h.url}${path}`, init);
  return { status: response.status, body: (await response.json()) as Reply['body'] };
}

async function claim(h: Harness, activeRunIds: string[] = [], launcherId = 'jonas', token = ONE): Promise<Reply['body']['run']> {
  const reply = await call(h, '/agent/claim', token, { launcherId, activeRunIds });
  assert.equal(reply.status, 200);
  return reply.body.run;
}

async function claimToken(h: Harness, activeRunIds: string[] = []): Promise<string> {
  const run = await claim(h, activeRunIds);
  assert.ok(run);
  return run.runToken;
}

function startCall(h: Harness, runId: string, containerToken: string): Promise<Reply> {
  return call(h, `/agent/runs/${runId}/start`, containerToken, {});
}

async function begin(h: Harness, runId: string, containerToken: string): Promise<string> {
  const reply = await startCall(h, runId, containerToken);
  assert.equal(reply.status, 200, runId);
  return reply.body.runToken ?? '';
}

async function claimStarted(h: Harness): Promise<string> {
  return begin(h, 'run-1', await claimToken(h));
}

function line(seq: number, text = `line ${seq}`): object {
  return { seq, kind: 'line', text };
}

function report(h: Harness, runId: string, token: string, records: object[]): Promise<Reply> {
  return call(h, `/agent/runs/${runId}/records`, token, { runId, records });
}

async function state(h: Harness, runId: string): Promise<string | undefined> {
  return (await call(h, `/agent/runs/${runId}`, ONE)).body.state;
}

test('BULLPEN-537: the built reporter drives a claimed run to confirmed without leaking its token or a secret', async (t) => {
  const h = await start(t);
  const dir = mkdtempSync(join(tmpdir(), 'intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'env');
  h.intake.queueRun('run-1', IMAGE, JOB);
  const run = await claim(h);
  assert.deepEqual({ runId: run?.runId, imageDigest: run?.imageDigest }, { runId: 'run-1', imageDigest: IMAGE });
  const token = await begin(h, 'run-1', run?.runToken ?? '');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
    console.log(JSON.stringify({ said: ${JSON.stringify(SECRET)} }));
    process.stderr.write(${JSON.stringify(SECRET)});
    process.exitCode = 3;`;
  const args = [CLI, '--url', `${h.url}/agent/runs/run-1/records`, '--run-id', 'run-1', '--spool', join(dir, 'spool'), '--', process.execPath, '-e', script];
  const child = spawn(process.execPath, args, { stdio: 'ignore', env: { ...process.env, BULLPEN_RUN_TOKEN: token, COPIED: `x${token}`, KEPT: 'yes' } });
  t.after(() => void child.kill('SIGKILL'));
  const [code] = await once(child, 'close');

  assert.equal(code, 0);
  const env = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(env['KEPT'], 'yes');
  assert.equal(env['BULLPEN_RUN_TOKEN'], undefined);
  assert.equal(env['COPIED'], undefined);
  assert.equal(await state(h, 'run-1'), 'confirmed');
  assert.deepEqual(h.intake.readRun('run-1')?.records, [
    line(1, JSON.stringify({ said: '[redacted]' })),
    { seq: 2, kind: 'exit', code: 3, stderrTail: '[redacted]' },
  ]);
});

test('BULLPEN-537: a claim is handed out again only while the run is silent and inactive, and the old token dies', async (t) => {
  const h = await start(t);
  assert.equal(await claim(h), null);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const first = await claimToken(h);
  assert.equal(await claim(h, ['run-1']), null);
  assert.equal(await claim(h, [], 'two', TWO), null);
  const second = await claimToken(h);

  assert.notEqual(second, first);
  assert.equal((await startCall(h, 'run-1', first)).status, 401);
  assert.equal((await report(h, 'run-1', first, [line(1)])).status, 401);
  assert.equal((await report(h, 'run-1', second, [line(1)])).status, 401);
  const runToken = await begin(h, 'run-1', second);
  assert.equal((await report(h, 'run-1', runToken, [line(1)])).body.ackedThrough, 1);
  assert.equal(await claim(h), null);
  const stored = JSON.stringify(h.db.prepare('SELECT * FROM agent_runs').all());
  for (const token of [second, runToken]) assert.ok(stored.includes(createHash('sha256').update(token).digest('hex')));
  for (const token of [first, second, runToken, ONE, TWO]) assert.ok(!stored.includes(token));
});

test('BULLPEN-537: stopped runs say stop, lost runs say confirmed, neither is handed out again', async (t) => {
  const h = await start(t);
  for (const id of ['unclaimed', 'stopped', 'lost']) h.intake.queueRun(id, IMAGE, JOB);
  h.intake.stopRun('unclaimed');
  const stopped = await begin(h, 'stopped', await claimToken(h));
  h.intake.stopRun('stopped');
  const lostToken = await claimToken(h, ['stopped']);
  assert.equal((await call(h, '/agent/runs/lost/lost', ONE, { reason: `died near ${SECRET}` })).status, 200);
  assert.equal((await call(h, '/agent/runs/lost/lost', ONE, { reason: 'again' })).status, 200);

  assert.equal(await claim(h, ['stopped', 'lost']), null);
  assert.equal(await state(h, 'stopped'), 'stop');
  assert.equal(await state(h, 'lost'), 'confirmed');
  assert.equal(h.intake.readRun('lost')?.lostReason, 'died near [redacted]');
  assert.ok(lostToken);
  assert.equal((await report(h, 'stopped', stopped, [{ seq: 1, kind: 'exit', code: 1, stderrTail: '' }])).body.ackedThrough, 1);
  assert.equal(await state(h, 'stopped'), 'confirmed');
});

test('BULLPEN-537: bad logins, strangers, bad versions, bad bodies and big bodies are refused', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  h.intake.queueRun('run-2', IMAGE, JOB);
  const token = await claimStarted(h);
  const claimBody = { launcherId: 'jonas', activeRunIds: [] };
  const batch = { runId: 'run-1', records: [line(1)] };
  const records = '/agent/runs/run-1/records';
  const cases: ReadonlyArray<readonly [number, string, string | undefined, (object | string)?]> = [
    [401, '/agent/claim', undefined, claimBody],
    [401, '/agent/claim', token, claimBody],
    [401, '/agent/claim', TWO, claimBody],
    [401, '/agent/runs/run-1', 'wrong'],
    [401, records, ONE, batch],
    [401, records, undefined, batch],
    [404, '/agent/runs/nope', ONE],
    [404, '/agent/runs/run-1', TWO],
    [404, '/agent/runs/run-2', ONE],
    [404, '/agent/runs/run-1/lost', TWO, { reason: 'x' }],
    [404, '/agent/runs/nope/records', token, batch],
    [404, '/agent/other', ONE],
    [426, '/agent/claim', ONE, JSON.stringify({ contractVersion: 2 })],
    [426, records, token, JSON.stringify({ contractVersion: 2 })],
    [400, '/agent/claim', ONE, '{'],
    [400, '/agent/claim', ONE, JSON.stringify(claimBody)],
    [400, '/agent/claim', ONE, { launcherId: 'jonas' }],
    [400, '/agent/runs/run-1/lost', ONE, {}],
    [400, records, token, { runId: 'run-1', records: [] }],
    [400, records, token, { runId: 'run-2', records: [line(1)] }],
    [413, '/agent/claim', ONE, { ...claimBody, padding: 'x'.repeat(70 * 1024) }],
    [413, records, token, 'x'.repeat(33 * 1024 * 1024)],
  ];
  for (const [status, path, login, body] of cases) {
    const reply = await call(h, path, login, body);
    assert.equal(reply.status, status, `${path} ${login} ${JSON.stringify(body)?.slice(0, 80)}`);
  }
  assert.equal(h.intake.readRun('run-1')?.lostReason, undefined);
  assert.deepEqual(h.intake.readRun('run-1')?.records, []);
});

test('BULLPEN-537: a run id the launcher would reject is never queued', async (t) => {
  const h = await start(t);
  for (const id of ['', '-run', '_run', 'run.1', 'r'.repeat(65)]) assert.throws(() => h.intake.queueRun(id, IMAGE, JOB), id);
  assert.equal(await claim(h), null);
});

test('BULLPEN-537: records and ackedThrough are saved together or not at all', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const token = await claimStarted(h);
  h.db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON agent_run_records WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'disk'); END");

  assert.equal((await report(h, 'run-1', token, [line(1), line(2)])).status, 503);
  const run = h.intake.readRun('run-1');
  assert.deepEqual({ ackedThrough: run?.ackedThrough, records: run?.records }, { ackedThrough: 0, records: [] });

  h.db.exec('DROP TRIGGER fail_second');
  assert.equal((await report(h, 'run-1', token, [line(1), line(2)])).body.ackedThrough, 2);
  assert.equal((await report(h, 'run-1', token, [line(2), line(3)])).body.ackedThrough, 3);
  assert.deepEqual(h.intake.readRun('run-1')?.records, [line(1), line(2), line(3)]);
});

async function uploadWhile(h: Harness, path: string, token: string, payload: object, meanwhile: () => Promise<unknown> | void): Promise<number | undefined> {
  const body = JSON.stringify({ contractVersion: CONTRACT_VERSION, ...payload });
  const received = once(h.server, 'request');
  const upload = httpRequest(`${h.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  const answered = once(upload, 'response') as Promise<[IncomingMessage]>;
  upload.write(body.slice(0, 10));
  await received;
  await meanwhile();
  upload.end(body.slice(10));
  const [response] = await answered;
  response.resume();
  return response.statusCode;
}

test('BULLPEN-537: a token replaced while its records are still uploading saves nothing', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const old = await claimStarted(h);
  const replace = (): void => void h.db.prepare('UPDATE agent_runs SET token_hash = ?').run('0'.repeat(64));

  assert.equal(await uploadWhile(h, '/agent/runs/run-1/records', old, { runId: 'run-1', records: [line(1)] }, replace), 401);
  assert.deepEqual(h.intake.readRun('run-1')?.records, []);
});

test('BULLPEN-558: a container token replaced or used while its start is uploading gets no job', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const replaced = await claimToken(h);
  assert.equal(await uploadWhile(h, '/agent/runs/run-1/start', replaced, {}, () => claimToken(h)), 401);

  const current = await claimToken(h);
  assert.equal(await uploadWhile(h, '/agent/runs/run-1/start', current, {}, () => begin(h, 'run-1', current)), 401);
});

async function restart(t: TestContext, h: Harness): Promise<Harness> {
  const redactor = new Redactor();
  const intake = createAgentIntake({ db: h.db, redactor, launcherTokens: new Map([['jonas', ONE]]), now: () => new Date(0) });
  const server = createServer((request, response) => intake.handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { db: h.db, intake, server, url: `http://127.0.0.1:${address.port}` };
}

test('BULLPEN-537: a run token printed or reported after a restart is still redacted', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const token = await claimStarted(h);

  await report(await restart(t, h), 'run-1', token, [line(1, `token ${token}`)]);
  await call(await restart(t, h), '/agent/runs/run-1/lost', ONE, { reason: `env had TOKEN=x${token}.` });

  const run = h.intake.readRun('run-1');
  assert.equal(run?.lostReason, 'env had TOKEN=x[redacted].');
  assert.deepEqual(run?.records, [line(1, 'token [redacted]')]);
});

test('BULLPEN-537: a secret cut by the stderr tail limit leaves no fragment', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const token = await claimStarted(h);
  const tail = `${token.slice(5)}|${'.'.repeat(2_000)}`.slice(0, 1_900) + SECRET;
  const padded = tail.padEnd(2_000, '!');

  await report(h, 'run-1', token, [{ seq: 1, kind: 'exit', code: 1, stderrTail: padded }]);

  const [saved] = h.intake.readRun('run-1')?.records ?? [];
  assert.ok(saved?.kind === 'exit');
  assert.ok(!saved.stderrTail.includes(token.slice(-8)));
  assert.ok(saved.stderrTail.endsWith(`[redacted]${'!'.repeat(padded.length - tail.length)}`));
});

test('BULLPEN-537: the command cannot read the run token from the reporter process', linuxOnly('needs /proc'), async (t) => {
  const h = await start(t);
  const dir = mkdtempSync(join(tmpdir(), 'intake-proc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = join(dir, 'environ');
  h.intake.queueRun('run-1', IMAGE, JOB);
  const token = await claimStarted(h);
  const script = `const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync('/proc/' + process.ppid + '/environ'));`;
  const args = [CLI, '--url', `${h.url}/agent/runs/run-1/records`, '--run-id', 'run-1', '--spool', join(dir, 'spool'), '--', process.execPath, '-e', script];
  const child = spawn(process.execPath, args, { stdio: 'ignore', env: { ...process.env, BULLPEN_RUN_TOKEN: token, COPIED: `x${token}`, KEPT: 'yes' } });
  t.after(() => void child.kill('SIGKILL'));
  const [code] = await once(child, 'close');

  assert.equal(code, 0);
  const environ = readFileSync(seen, 'utf8');
  assert.ok(environ.includes('KEPT=yes'));
  assert.ok(!environ.includes(token));
  assert.equal(await state(h, 'run-1'), 'confirmed');
});

type Handler = (request: IncomingMessage, response: ServerResponse, intake: AgentIntake) => void;

function intercept(h: Harness, handler: Handler): void {
  h.server.removeAllListeners('request');
  h.server.on('request', (request: IncomingMessage, response: ServerResponse) => handler(request, response, h.intake));
}

function restartedIntake(h: Harness): AgentIntake {
  return createAgentIntake({ db: h.db, redactor: new Redactor(), launcherTokens: new Map([['jonas', ONE]]), now: () => new Date(0) });
}

function tempHome(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function nodeJob(script: string, job: Partial<Job> = {}): Job {
  return { ...JOB, command: process.execPath, args: ['-e', script], ...job };
}

function startAgent(t: TestContext, h: Harness, home: string, containerToken: string) {
  const env = {
    PATH: process.env['PATH'],
    HOME: home,
    BULLPEN_SPOOL_DIR: home,
    BULLPEN_AGENT_URL: `${h.url}/`,
    BULLPEN_RUN_ID: 'run-1',
    BULLPEN_RUN_TOKEN: containerToken,
    COPIED: `x${containerToken}`,
  };
  const child = spawn(process.execPath, [AGENT], { stdio: ['ignore', 'ignore', 'pipe'], env });
  t.after(() => void child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const done = once(child, 'close').then(([code]) => ({ code: code as number | null, stderr }));
  return { child, done };
}

function spoolText(home: string): string {
  return readdirSync(home)
    .filter((name) => name.startsWith('.reporter-'))
    .map((name) => readFileSync(join(home, name, 'spool'), 'utf8'))
    .join('');
}

function databaseText(h: Harness): string {
  const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return tables.map((table) => JSON.stringify(h.db.prepare(`SELECT * FROM "${String(table['name'])}"`).all())).join('');
}

function assertHoldsNone(text: string, secrets: readonly string[], where: string): void {
  for (const secret of secrets) {
    for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) assert.ok(!text.includes(form), `${where} holds ${form}`);
  }
}

test('BULLPEN-558: the agent swaps its token, runs the job and finishes without leaking a token or a secret', async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  const seen = join(home, 'seen');
  const script = `const fs = require('node:fs');
    const prompt = fs.readFileSync(0, 'utf8');
    fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ env: process.env, cwd: process.cwd(), prompt }));
    console.log(process.env.API_KEY);
    console.log(process.env.PEM);
    console.log(JSON.stringify({ key: process.env.API_KEY }));
    process.stderr.write(process.env.PEM);
    process.exitCode = 3;`;
  h.intake.queueRun('run-1', IMAGE, nodeJob(script, { prompt: 'do the ticket', env: { PLAIN: 'production' }, secretEnv: { API_KEY, PEM } }));
  const containerToken = await claimToken(h);

  const { code, stderr } = await startAgent(t, h, home, containerToken).done;

  assert.equal(code, 0, stderr);
  const command = JSON.parse(readFileSync(seen, 'utf8')) as { env: Record<string, string>; cwd: string; prompt: string };
  assert.equal(command.prompt, 'do the ticket');
  assert.equal(command.cwd, realpathSync(home));
  assert.deepEqual(Object.keys(command.env).filter((name) => !name.startsWith('__')).sort(), ['API_KEY', 'HOME', 'PATH', 'PEM', 'PLAIN']);
  const runHash = String(h.db.prepare('SELECT token_hash FROM agent_runs').get()?.['token_hash']);
  for (const value of Object.values(command.env)) {
    assert.ok(!value.includes(containerToken));
    assert.notEqual(createHash('sha256').update(value).digest('hex'), runHash);
  }
  assert.equal(await state(h, 'run-1'), 'confirmed');
  assert.deepEqual(h.intake.readRun('run-1')?.records, [
    line(1, '[redacted]'),
    line(2, '[redacted]'),
    line(3, '[redacted]'),
    line(4, JSON.stringify({ key: '[redacted]' })),
    { seq: 5, kind: 'exit', code: 3, stderrTail: '[redacted]' },
  ]);
  const secrets = [containerToken, API_KEY, ...PEM.split('\n')];
  assertHoldsNone(spoolText(home), secrets, 'the spool');
  assertHoldsNone(databaseText(h), secrets, 'the database');
  assertHoldsNone(stderr, secrets, 'the agent log');
  assert.equal((await startCall(h, 'run-1', containerToken)).status, 401);
  assert.equal((await report(h, 'run-1', containerToken, [line(6)])).status, 401);
});

test('BULLPEN-558: when the start answer is lost, the retry is refused, nothing runs and the launcher ends the run', async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  const marker = join(home, 'ran');
  h.intake.queueRun('run-1', IMAGE, nodeJob(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`));
  const containerToken = await claimToken(h);
  let drop = true;
  intercept(h, (request, response, intake) => {
    if (drop && request.url?.endsWith('/start')) {
      drop = false;
      response.end = () => request.socket.destroy() as unknown as ServerResponse;
    }
    intake.handle(request, response);
  });

  const { code, stderr } = await startAgent(t, h, home, containerToken).done;

  assert.equal(code, 1, stderr);
  assert.match(stderr, /refused to start the run with status 401/);
  assert.equal(existsSync(marker), false);
  assert.equal((await startCall(h, 'run-1', containerToken)).status, 401);
  assert.equal(await claim(h, ['run-1']), null);
  assert.equal(await state(h, 'run-1'), 'running');
  assert.equal((await call(h, '/agent/runs/run-1/lost', ONE, { reason: 'the reporter exited with status 1' })).status, 200);
  assert.equal(await state(h, 'run-1'), 'confirmed');
});

test('BULLPEN-558: a start that failed before it was saved is retried', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const containerToken = await claimToken(h);
  let fail = true;
  intercept(h, (request, response, intake) => {
    if (fail && request.url?.endsWith('/start')) {
      fail = false;
      response.writeHead(503).end();
    } else intake.handle(request, response);
  });

  const { code, stderr } = await startAgent(t, h, tempHome(t), containerToken).done;

  assert.equal(code, 0, stderr);
  assert.equal(await state(h, 'run-1'), 'confirmed');
});

test('BULLPEN-558: secrets stay redacted when Bullpen restarts after the run started', async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  h.intake.queueRun('run-1', IMAGE, nodeJob('console.log(process.env.API_KEY)', { secretEnv: { API_KEY } }));
  const containerToken = await claimToken(h);
  let next: AgentIntake | undefined;
  intercept(h, (request, response, intake) => {
    if (request.url?.endsWith('/records')) next ??= restartedIntake(h);
    (next ?? intake).handle(request, response);
  });

  const { code, stderr } = await startAgent(t, h, home, containerToken).done;

  assert.equal(code, 0, stderr);
  assert.ok(next);
  assert.deepEqual(next.readRun('run-1')?.records, [line(1, '[redacted]'), { seq: 2, kind: 'exit', code: 0, stderrTail: '' }]);
  assertHoldsNone(databaseText(h), [API_KEY], 'the database');
});

test('BULLPEN-558: a restart ends every run that had not started, claimed or queued', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  h.intake.queueRun('run-2', IMAGE, JOB);
  const containerToken = await claimToken(h);

  const next = await restart(t, h);

  for (const id of ['run-1', 'run-2']) assert.match(next.intake.readRun(id)?.lostReason ?? '', /restarted before the run started/, id);
  assert.equal((await startCall(next, 'run-1', containerToken)).status, 401);
  assert.equal(await state(next, 'run-1'), 'confirmed');
  assert.equal(await claim(next), null);
});

test('BULLPEN-558: a run stopped before it started is over at once and its job is never handed out', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  h.intake.queueRun('run-2', IMAGE, JOB);
  const containerToken = await claimToken(h);
  h.intake.stopRun('run-1');
  h.intake.stopRun('run-2');

  assert.equal((await startCall(h, 'run-1', containerToken)).status, 401);
  assert.equal(await state(h, 'run-1'), 'confirmed');
  assert.equal(await claim(h), null);
});

test('BULLPEN-558: a signal that arrives before the command starts reports the run without starting it', async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  const marker = join(home, 'ran');
  h.intake.queueRun('run-1', IMAGE, nodeJob(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`));
  const containerToken = await claimToken(h);
  let signal = (): void => undefined;
  intercept(h, (request, response, intake) => {
    if (!request.url?.endsWith('/start')) return intake.handle(request, response);
    signal();
    void sleep(300).then(() => intake.handle(request, response));
  });
  const agent = startAgent(t, h, home, containerToken);
  signal = () => void agent.child.kill('SIGTERM');

  const { code, stderr } = await agent.done;

  assert.equal(code, 0, stderr);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(h.intake.readRun('run-1')?.records, [{ seq: 1, kind: 'exit', code: -1, stderrTail: 'stopped before the command started' }]);
  assert.equal(await state(h, 'run-1'), 'confirmed');
});

test('BULLPEN-558: a started run whose container vanished without reporting is ended at the next claim', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  await claimStarted(h);

  assert.equal(await claim(h, ['run-1']), null);
  assert.equal(await state(h, 'run-1'), 'running');
  assert.equal(await claim(h), null);
  assert.equal(await state(h, 'run-1'), 'confirmed');
});

test('BULLPEN-558: a job that cannot be redacted or spawned is refused without quoting it', async (t) => {
  const h = await start(t);
  const cases: ReadonlyArray<readonly [string, Partial<Job>]> = [
    ['short secret', { secretEnv: { KEY: 'short' } }],
    ['null byte in a secret', { secretEnv: { KEY: `${API_KEY}\0` } }],
    ['null byte in an argument', { args: [`${API_KEY}\0`] }],
    ['no command', { command: '' }],
  ];
  for (const [name, job] of cases) {
    assert.throws(() => h.intake.queueRun('run-1', IMAGE, { ...JOB, ...job }), (error: Error) => !error.message.includes(API_KEY), name);
  }
  assert.equal(await claim(h), null);
});

test('BULLPEN-558: the command cannot read a token or a secret from the agent environment', linuxOnly('needs /proc'), async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  const seen = join(home, 'environ');
  const script = `const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync('/proc/' + process.ppid + '/environ'));`;
  h.intake.queueRun('run-1', IMAGE, nodeJob(script, { secretEnv: { API_KEY } }));
  const containerToken = await claimToken(h);

  const { code, stderr } = await startAgent(t, h, home, containerToken).done;

  assert.equal(code, 0, stderr);
  const environ = readFileSync(seen, 'utf8');
  assert.ok(environ.includes('BULLPEN_RUN_ID=run-1'));
  assert.ok(!environ.includes(containerToken));
  assert.ok(!environ.includes(API_KEY));
});

test('BULLPEN-558: a start in another contract version or with the wrong login uses nothing up', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE, JOB);
  const containerToken = await claimToken(h);
  const path = '/agent/runs/run-1/start';

  assert.equal((await call(h, path, containerToken, JSON.stringify({ contractVersion: CONTRACT_VERSION + 1 }))).status, 426);
  for (const login of [undefined, ONE, 'wrong']) assert.equal((await call(h, path, login, {})).status, 401, String(login));
  assert.equal((await startCall(h, 'run-1', containerToken)).status, 200);
});

test('BULLPEN-558: the agent refuses a start answer in another contract version without running or quoting it', async (t) => {
  const h = await start(t);
  const home = tempHome(t);
  const marker = join(home, 'ran');
  const job = nodeJob(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`, { secretEnv: { API_KEY } });
  intercept(h, (_request, response) => {
    response.end(JSON.stringify({ contractVersion: CONTRACT_VERSION + 1, runToken: 'x'.repeat(43), job }));
  });

  const { code, stderr } = await startAgent(t, h, home, 'c'.repeat(43)).done;

  assert.equal(code, 1, stderr);
  assert.match(stderr, /start answer is not usable/);
  assert.equal(existsSync(marker), false);
  assertHoldsNone(stderr, [API_KEY], 'the agent log');
});
