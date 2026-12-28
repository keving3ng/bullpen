import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import type { Job } from './contract.js';
import { createContainerHost } from './intake-listener.js';
import type { RemoteRuntime } from './remote-attempt.js';

const JONAS_TOKEN = 'jonas-launcher-token';
const BECKWITH_TOKEN = 'beckwith-launcher-token';
const IMAGE = `sha256:${'a'.repeat(64)}`;
const NOTES = [{ area: 'project' as const, name: 'mine.md', text: 'project note' }, { area: 'shared' as const, name: 'all.md', text: 'shared note' }];
const JOB: Job = { command: 'true', args: [], prompt: '', env: {}, secretEnv: {}, workspace: { repo: 'https://github.com/o/r.git', baseRef: 'main', notes: NOTES } };

interface Grant {
  runId: string;
  runToken: string;
}

interface Host {
  runtime: RemoteRuntime;
  claim: (launcherId: string, token: string) => Promise<{ status: number; run?: Grant | null }>;
  post: (path: string, token: string, body: object) => Promise<Record<string, unknown>>;
}

async function host(t: TestContext, beckwithToken: string | undefined, jonasToken: string | null = JONAS_TOKEN, db = openDatabase(':memory:')): Promise<Host> {
  const created = createContainerHost({
    db, redactor: new Redactor(), port: 0, wanted: true, bind: '127.0.0.1', sources: ['127.0.0.1'],
    readLauncherToken: async () => jonasToken ?? undefined,
    readBeckwithToken: async () => beckwithToken,
  });
  await created.start();
  t.after(() => created.stop());
  const address = created.address();
  assert.ok(address !== null && typeof address === 'object');
  const send = async (path: string, token: string, body: object): Promise<Response> =>
    fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ contractVersion: 1, ...body }) });
  return {
    runtime: created.runtime,
    claim: async (launcherId, token) => {
      const response = await send('/agent/claim', token, { launcherId, activeRunIds: [], releasedImage: IMAGE });
      const body = (await response.json()) as { run?: Grant | null };
      return { status: response.status, ...body };
    },
    post: async (path, token, body) => (await (await send(path, token, body)).json()) as Record<string, unknown>,
  };
}

test('BULLPEN-656: beckwith cannot claim an untargeted run, and jonas can', async (t) => {
  const h = await host(t, BECKWITH_TOKEN);
  h.runtime.intake.queueRun('run-1', undefined, JOB);
  assert.equal((await h.claim('beckwith', BECKWITH_TOKEN)).run, null);
  assert.equal((await h.claim('jonas', JONAS_TOKEN)).run?.runId, 'run-1');
});

test('BULLPEN-656: jonas cannot claim a beckwith run, and beckwith can', async (t) => {
  const h = await host(t, BECKWITH_TOKEN);
  h.runtime.intake.queueRun('run-1', undefined, JOB, 'beckwith');
  assert.equal((await h.claim('jonas', JONAS_TOKEN)).run, null);
  assert.equal((await h.claim('beckwith', BECKWITH_TOKEN)).run?.runId, 'run-1');
});

test('BULLPEN-656: without its own secret, or with a copy of the jonas one, beckwith cannot log in', async (t) => {
  for (const [saved, presented] of [[undefined, BECKWITH_TOKEN], [JONAS_TOKEN, JONAS_TOKEN]] as const) {
    const h = await host(t, saved);
    assert.equal((await h.claim('beckwith', presented)).status, 401, presented);
  }
});

test('BULLPEN-656: without the jonas secret an untargeted run is still refused', async (t) => {
  const h = await host(t, BECKWITH_TOKEN, null);
  assert.throws(() => h.runtime.intake.queueRun('run-1', undefined, JOB), /agent-launcher-token/);
});

test('BULLPEN-656: a beckwith run gets project notes only and returns no notes or commits', async (t) => {
  const h = await host(t, BECKWITH_TOKEN);
  h.runtime.intake.queueRun('run-1', undefined, JOB, 'beckwith');
  const grant = (await h.claim('beckwith', BECKWITH_TOKEN)).run;
  assert.ok(grant);
  const { runToken, job } = await h.post('/agent/runs/run-1/start', grant.runToken, {});
  assert.deepEqual((job as Job).workspace?.notes, [NOTES[0]]);
  const files = { notes: NOTES, bundle: Buffer.from('commits').toString('base64') };
  await h.post('/agent/runs/run-1/records', String(runToken), { runId: 'run-1', records: [{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }] });
  const [record] = h.runtime.intake.readRun('run-1')?.records ?? [];
  assert.ok(record?.kind === 'exit');
  assert.deepEqual([record.files?.notes, record.files?.bundle, record.files?.unsavedCommits], [undefined, undefined, 'commits from beckwith are never applied on jonas']);
});

test('BULLPEN-661: a beckwith run Bullpen pushes for keeps the commits it returns', async (t) => {
  const h = await host(t, BECKWITH_TOKEN);
  h.runtime.intake.queueRun('run-1', undefined, JOB, 'beckwith', true);
  const grant = (await h.claim('beckwith', BECKWITH_TOKEN)).run;
  assert.ok(grant);
  const { runToken } = await h.post('/agent/runs/run-1/start', grant.runToken, {});
  const files = { bundle: Buffer.from('commits').toString('base64') };
  await h.post('/agent/runs/run-1/records', String(runToken), { runId: 'run-1', records: [{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }] });
  const [record] = h.runtime.intake.readRun('run-1')?.records ?? [];
  assert.ok(record?.kind === 'exit');
  assert.deepEqual([record.files?.bundle, record.files?.unsavedCommits], [files.bundle, undefined]);
});

test('BULLPEN-661: a restart during a beckwith run keeps the commits it returns', async (t) => {
  const db = openDatabase(':memory:');
  const before = await host(t, BECKWITH_TOKEN, JONAS_TOKEN, db);
  before.runtime.intake.queueRun('run-1', undefined, JOB, 'beckwith', true);
  const grant = (await before.claim('beckwith', BECKWITH_TOKEN)).run;
  assert.ok(grant);
  const { runToken } = await before.post('/agent/runs/run-1/start', grant.runToken, {});
  const after = await host(t, BECKWITH_TOKEN, JONAS_TOKEN, db);
  const files = { bundle: Buffer.from('commits').toString('base64') };
  await after.post('/agent/runs/run-1/records', String(runToken), { runId: 'run-1', records: [{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }] });
  const [record] = after.runtime.intake.readRun('run-1')?.records ?? [];
  assert.ok(record?.kind === 'exit');
  assert.equal(record.files?.bundle, files.bundle);
});
