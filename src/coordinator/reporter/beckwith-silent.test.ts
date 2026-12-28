import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import { createAgentIntake } from './intake.js';

const TOKEN = 'beckwith-launcher-token';
const IMAGE = `sha256:${'a'.repeat(64)}`;
const MINUTE_MS = 60_000;

test('BULLPEN-658: only a beckwith run silent for 2 h 20 min is recorded lost', async (t) => {
  let minutes = 0;
  const db = openDatabase(':memory:');
  const intake = createAgentIntake({ db, redactor: new Redactor(), launcherTokens: new Map([['beckwith', TOKEN]]), now: () => new Date(minutes * MINUTE_MS) });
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
  const post = async (path: string, token: string, body: object): Promise<Record<string, unknown>> => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ contractVersion: 1, ...body }) });
    return (await response.json()) as Record<string, unknown>;
  };
  const job = { command: 'true', args: [], prompt: '', env: {}, secretEnv: {} };
  intake.queueRun('far', undefined, job, 'beckwith');
  intake.queueRun('local', undefined, job);
  const { run } = await post('/agent/claim', TOKEN, { launcherId: 'beckwith', activeRunIds: [], releasedImage: IMAGE });
  const { runToken } = await post('/agent/runs/far/start', (run as { runToken: string }).runToken, {});
  minutes = 60;
  await post('/agent/runs/far/records', String(runToken), { runId: 'far', records: [{ seq: 1, kind: 'line', text: 'still here' }] });
  minutes = 60 + 139;
  assert.equal(intake.readRun('far')?.lostReason, undefined);
  minutes = 60 + 141;
  assert.equal(intake.readRun('far')?.lostReason, 'beckwith was silent for longer than its containers can live');
  assert.equal(intake.readRun('local')?.lostReason, undefined);
});
