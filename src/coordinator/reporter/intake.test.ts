import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { linuxOnly } from '../../linux-only.js';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import { CONTRACT_VERSION } from './contract.js';
import { createAgentIntake } from './intake.js';
import type { AgentIntake } from './intake.js';

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
const IMAGE = `sha256:${'a'.repeat(64)}`;
const ONE = 'launcher-one-token';
const TWO = 'launcher-two-token';
const SECRET = 'registered "secret" value';

interface Harness {
  db: DatabaseSync;
  intake: AgentIntake;
  server: Server;
  url: string;
}

interface Reply {
  status: number;
  body: { contractVersion: number; state?: string; ackedThrough?: number; run?: { runId: string; runToken: string; imageDigest: string } | null };
}

async function start(t: TestContext): Promise<Harness> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const launcherTokens = new Map([['one', ONE], ['two', TWO]]);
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

async function claim(h: Harness, activeRunIds: string[] = [], launcherId = 'one', token = ONE): Promise<Reply['body']['run']> {
  const reply = await call(h, '/agent/claim', token, { launcherId, activeRunIds });
  assert.equal(reply.status, 200);
  return reply.body.run;
}

async function claimToken(h: Harness, activeRunIds: string[] = []): Promise<string> {
  const run = await claim(h, activeRunIds);
  assert.ok(run);
  return run.runToken;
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
  h.intake.queueRun('run-1', IMAGE);
  const run = await claim(h);
  assert.deepEqual({ runId: run?.runId, imageDigest: run?.imageDigest }, { runId: 'run-1', imageDigest: IMAGE });
  const token = run?.runToken ?? '';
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
  h.intake.queueRun('run-1', IMAGE);
  const first = await claimToken(h);
  assert.equal(await claim(h, ['run-1']), null);
  assert.equal(await claim(h, [], 'two', TWO), null);
  const second = await claimToken(h);

  assert.notEqual(second, first);
  assert.equal((await report(h, 'run-1', first, [line(1)])).status, 401);
  assert.equal((await report(h, 'run-1', second, [line(1)])).body.ackedThrough, 1);
  assert.equal(await claim(h), null);
  const stored = JSON.stringify(h.db.prepare('SELECT * FROM agent_runs').all());
  assert.ok(stored.includes(createHash('sha256').update(second).digest('hex')));
  for (const token of [first, second, ONE, TWO]) assert.ok(!stored.includes(token));
});

test('BULLPEN-537: stopped runs say stop, lost runs say confirmed, neither is handed out again', async (t) => {
  const h = await start(t);
  for (const id of ['unclaimed', 'stopped', 'lost']) h.intake.queueRun(id, IMAGE);
  h.intake.stopRun('unclaimed');
  const stopped = await claimToken(h);
  h.intake.stopRun('stopped');
  const lostToken = await claimToken(h);
  assert.equal((await call(h, '/agent/runs/lost/lost', ONE, { reason: `died near ${SECRET}` })).status, 200);
  assert.equal((await call(h, '/agent/runs/lost/lost', ONE, { reason: 'again' })).status, 200);

  assert.equal(await claim(h), null);
  assert.equal(await state(h, 'stopped'), 'stop');
  assert.equal(await state(h, 'lost'), 'confirmed');
  assert.equal(h.intake.readRun('lost')?.lostReason, 'died near [redacted]');
  assert.ok(lostToken);
  assert.equal((await report(h, 'stopped', stopped, [{ seq: 1, kind: 'exit', code: 1, stderrTail: '' }])).body.ackedThrough, 1);
  assert.equal(await state(h, 'stopped'), 'confirmed');
});

test('BULLPEN-537: bad logins, strangers, bad versions, bad bodies and big bodies are refused', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE);
  h.intake.queueRun('run-2', IMAGE);
  const token = await claimToken(h);
  const claimBody = { launcherId: 'one', activeRunIds: [] };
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
    [400, '/agent/claim', ONE, { launcherId: 'one' }],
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
  for (const id of ['', '-run', '_run', 'run.1', 'r'.repeat(65)]) assert.throws(() => h.intake.queueRun(id, IMAGE), id);
  assert.equal(await claim(h), null);
});

test('BULLPEN-537: records and ackedThrough are saved together or not at all', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE);
  const token = await claimToken(h);
  h.db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON agent_run_records WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'disk'); END");

  assert.equal((await report(h, 'run-1', token, [line(1), line(2)])).status, 503);
  const run = h.intake.readRun('run-1');
  assert.deepEqual({ ackedThrough: run?.ackedThrough, records: run?.records }, { ackedThrough: 0, records: [] });

  h.db.exec('DROP TRIGGER fail_second');
  assert.equal((await report(h, 'run-1', token, [line(1), line(2)])).body.ackedThrough, 2);
  assert.equal((await report(h, 'run-1', token, [line(2), line(3)])).body.ackedThrough, 3);
  assert.deepEqual(h.intake.readRun('run-1')?.records, [line(1), line(2), line(3)]);
});

test('BULLPEN-537: a token replaced while its records are still uploading saves nothing', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE);
  const old = await claimToken(h);
  const body = JSON.stringify({ contractVersion: CONTRACT_VERSION, runId: 'run-1', records: [line(1)] });
  const received = once(h.server, 'request');
  const upload = httpRequest(`${h.url}/agent/runs/run-1/records`, { method: 'POST', headers: { authorization: `Bearer ${old}` } });
  const answered = once(upload, 'response') as Promise<[IncomingMessage]>;
  upload.write(body.slice(0, 10));
  await received;
  await claimToken(h);
  upload.end(body.slice(10));
  const [response] = await answered;
  response.resume();

  assert.equal(response.statusCode, 401);
  assert.deepEqual(h.intake.readRun('run-1')?.records, []);
});

async function restart(t: TestContext, h: Harness): Promise<Harness> {
  const redactor = new Redactor();
  const intake = createAgentIntake({ db: h.db, redactor, launcherTokens: new Map([['one', ONE]]), now: () => new Date(0) });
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
  h.intake.queueRun('run-1', IMAGE);
  const token = await claimToken(h);

  await report(await restart(t, h), 'run-1', token, [line(1, `token ${token}`)]);
  await call(await restart(t, h), '/agent/runs/run-1/lost', ONE, { reason: `env had TOKEN=x${token}.` });

  const run = h.intake.readRun('run-1');
  assert.equal(run?.lostReason, 'env had TOKEN=x[redacted].');
  assert.deepEqual(run?.records, [line(1, 'token [redacted]')]);
});

test('BULLPEN-537: a secret cut by the stderr tail limit leaves no fragment', async (t) => {
  const h = await start(t);
  h.intake.queueRun('run-1', IMAGE);
  const token = await claimToken(h);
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
  h.intake.queueRun('run-1', IMAGE);
  const token = await claimToken(h);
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
