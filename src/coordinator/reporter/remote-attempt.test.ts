import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from '../../async.js';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import { streamChild } from '../attempt.js';
import { createContainerHost } from './intake-listener.js';
import { containerJob, followRemoteRun, spawnRemoteClaude } from './remote-attempt.js';
import type { RemoteRuntime } from './remote-attempt.js';

const TOKEN = 'launcher-token-for-tests';
const IMAGE = `sha256:${'a'.repeat(64)}`;

async function answer(url: string, token: string, body: object): Promise<Record<string, unknown>> {
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ contractVersion: 1, ...body }) });
  return (await response.json()) as Record<string, unknown>;
}

async function host(): Promise<{ runtime: RemoteRuntime; base: string; stop: () => Promise<void> }> {
  const created = createContainerHost({ db: openDatabase(':memory:'), redactor: new Redactor(), port: 0, wanted: true, bind: '127.0.0.1', sources: ['127.0.0.1'], readLauncherToken: async () => TOKEN });
  await created.start();
  const address = created.address();
  assert.ok(address !== null && typeof address === 'object');
  return { runtime: { ...created.runtime, pollMs: 5 }, base: `http://127.0.0.1:${address.port}`, stop: () => created.stop() };
}

const noHooks = {
  onStarted: (): void => undefined,
  onNeverStarted: (): void => undefined,
  onFiles: (): void => undefined,
  onUnconfirmed: (): void => undefined,
  confirmWaitMs: (): number => 60_000,
};
const options = { cwd: '/nowhere', env: { HOME: '/host/home', GITHUB_TOKEN: 'ghp_0123456789', ANTHROPIC_API_KEY: '' }, user: undefined };

test('the prompt leaves the arguments, secrets are kept apart and host paths are dropped', () => {
  const job = containerJob(['-p', 'do it', '--verbose'], options.env);
  assert.deepEqual(job, { command: 'claude', args: ['-p', '--verbose'], prompt: 'do it', env: { ANTHROPIC_API_KEY: '' }, secretEnv: { GITHUB_TOKEN: 'ghp_0123456789' } });
});

test('a container run is followed through claim, start, lines and exit', async () => {
  const { runtime, base, stop } = await host();
  let started = 0;
  const child = spawnRemoteClaude(runtime, 'run-1', { ...noHooks, onStarted: () => { started += 1; } }, { args: ['-p', 'do it'], opts: options });
  const lines: string[] = [];
  const done = streamChild(child, (line) => lines.push(line), (text) => text);
  const claimed = await answer(`${base}/agent/claim`, TOKEN, { launcherId: 'jonas', activeRunIds: [], releasedImage: IMAGE });
  const grant = claimed['run'] as { runToken: string; imageDigest: string };
  assert.equal(grant.imageDigest, IMAGE);
  const { runToken } = await answer(`${base}/agent/runs/run-1/start`, grant.runToken, {});
  await answer(`${base}/agent/runs/run-1/records`, String(runToken), { runId: 'run-1', records: [{ seq: 1, kind: 'line', text: 'hello' }, { seq: 2, kind: 'exit', code: 3, stderrTail: 'bad' }] });
  const exit = await done;
  assert.deepEqual([exit.code, exit.stderrTail, lines, started], [3, 'bad', ['hello'], 1]);
  await stop();
});

test('a killed run that no launcher ever took ends and is reported as never started', async () => {
  const { runtime, stop } = await host();
  const reasons: string[] = [];
  const child = spawnRemoteClaude(runtime, 'run-2', { ...noHooks, onNeverStarted: (why) => reasons.push(why) }, { args: ['-p', 'do it'], opts: options });
  const done = streamChild(child, () => undefined, (text) => text);
  child.kill('SIGKILL');
  assert.equal((await done).code, -1);
  assert.equal(reasons.length, 1);
  await stop();
});

test('BULLPEN-527: a killed run stays open until the container confirms, and is reported when it never does', async () => {
  const { runtime, base, stop } = await host();
  const unconfirmed: string[] = [];
  let wait = 60_000;
  const hooks = { ...noHooks, onUnconfirmed: (why: string) => unconfirmed.push(why), confirmWaitMs: () => wait };
  const child = spawnRemoteClaude(runtime, 'run-4', hooks, { args: ['-p', 'do it'], opts: options });
  let closed = false;
  const done = streamChild(child, () => undefined, (text) => text).then((exit) => {
    closed = true;
    return exit;
  });
  const grant = (await answer(`${base}/agent/claim`, TOKEN, { launcherId: 'jonas', activeRunIds: [], releasedImage: IMAGE }))['run'] as { runToken: string };
  await answer(`${base}/agent/runs/run-4/start`, grant.runToken, {});
  child.kill('SIGKILL');
  await sleep(30);
  assert.deepEqual([closed, unconfirmed.length], [false, 0]);
  wait = 0;
  child.kill('SIGKILL');
  assert.equal((await done).code, -1);
  assert.equal(unconfirmed.length, 1);
  await stop();
});

test('a started run whose container disappears after its first line ends at the next claim', async () => {
  const { runtime, base, stop } = await host();
  const child = spawnRemoteClaude(runtime, 'run-3', noHooks, { args: ['-p', 'do it'], opts: options });
  const done = streamChild(child, () => undefined, (text) => text);
  const claim = { launcherId: 'jonas', activeRunIds: [], releasedImage: IMAGE };
  const grant = (await answer(`${base}/agent/claim`, TOKEN, claim))['run'] as { runToken: string };
  const { runToken } = await answer(`${base}/agent/runs/run-3/start`, grant.runToken, {});
  await answer(`${base}/agent/runs/run-3/records`, String(runToken), { runId: 'run-3', records: [{ seq: 1, kind: 'line', text: 'hello' }] });
  await answer(`${base}/agent/claim`, TOKEN, claim);
  const exit = await done;
  assert.equal(exit.code, -1);
  assert.match(exit.stderrTail, /never reported its exit/);
  await stop();
});

test('BULLPEN-527: read errors are retried, and giving up stops the run without crashing on a failing hook', async () => {
  let reads = 0;
  let stops = 0;
  const unconfirmed: string[] = [];
  const child = followRemoteRun(
    { intake: { queueRun: () => undefined, stopRun: () => { stops += 1; }, readRun: () => { reads += 1; throw new Error('database is locked'); } }, now: Date.now, pollMs: 1, queueWaitMs: 60_000, stopConfirmMs: 60_000 },
    'locked',
    { onStarted: () => undefined, onNeverStarted: () => undefined, onFiles: () => undefined, onUnconfirmed: (why) => { unconfirmed.push(why); throw new Error('also locked'); }, confirmWaitMs: () => 60_000 },
  );
  const failures: string[] = [];
  child.on('error', (error) => failures.push(error.message));
  await new Promise((resolve) => child.on('close', resolve));
  assert.deepEqual([reads > 1, stops, unconfirmed.length, failures], [true, 1, 1, ['database is locked']]);
});
