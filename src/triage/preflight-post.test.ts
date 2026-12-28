import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkbenchPreflightPoster } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { upsertHold } from '../store/holds.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';
import { recordVerdict } from './capability-ledger.js';
import type { PreflightResult } from './preflight.js';
import { connectPreflightPosts } from './preflight-post.js';
import { Redactor } from '../store/redact.js';

const AT = new Date('2026-12-28T12:00:00.000Z');
const SUPPORTED: PreflightResult = { verdict: 'supported', version: 3, gaps: [] };
const NEEDS_MAC: PreflightResult = { verdict: 'unavailable', version: 5, gaps: [{ reason: 'needs_kevins_mac', evidence: '~/', route: 'handoff', owner: 'foreground_agent', remedy: 'hand it over' }] };

function bullpen() {
  const db = openDatabase(':memory:');
  const posts: [string, Record<string, unknown>][] = [];
  const errors: string[] = [];
  const workbench = { up: true, fingerprint: 'one' };
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!workbench.up) return new Response('{"error":"down"}', { status: 503 });
    posts.push([new URL(String(url)).pathname, JSON.parse(String(init?.body)) as Record<string, unknown>]);
    return new Response('{}');
  };
  const outbox = createWorkbenchOutbox();
  connectPreflightPosts({
    db, outbox, poster: createWorkbenchPreflightPoster({ baseUrl: 'http://workbench.test', agent: 'bullpen', fetch, retryDelaysMs: [] }),
    fingerprint: () => workbench.fingerprint, everySeconds: 1_800, now: () => AT, onError: (message) => errors.push(message),
  });
  const check = (ticket: string, result: PreflightResult): void => {
    recordVerdict(db, new Redactor(), { ticket, workbenchProject: 'pour', fingerprint: workbench.fingerprint, result, now: AT });
  };
  const sent = async (): Promise<[string, Record<string, unknown>][]> => {
    await outbox.flush();
    return posts.splice(0);
  };
  return { db, errors, workbench, check, sent };
}

test('BULLPEN-700: each preflight result reaches Workbench once per check, with holds, and a config change sends an invalidation first', async () => {
  const { db, workbench, check, sent } = bullpen();
  check('POUR-1', SUPPORTED);
  check('POUR-2', NEEDS_MAC);
  assert.deepEqual(await sent(), [['/api/preflight', {
    checked_at: AT.getTime() / 1_000, ttl_seconds: 7_200, next_check_seconds: 1_800,
    results: [
      { task_id: 'POUR-1', task_version: 3, outcome: 'executable', reasons: [] },
      { task_id: 'POUR-2', task_version: 5, outcome: 'unsupported', reasons: [{ code: 'unsupported', owner: 'foreground_agent', message: 'hand it over' }] },
    ],
  }]]);
  assert.deepEqual(await sent(), [], 'an unchanged result is not sent again');

  upsertHold(db, { ticket: 'POUR-1', reason: 'later', setBy: 'kevin', setAt: AT.toISOString(), untilIso: undefined });
  const held = await sent();
  assert.deepEqual(held.map(([, body]) => body['results']), [[{ task_id: 'POUR-1', task_version: 3, outcome: 'refused', reasons: [{ code: 'held', owner: 'kevin', message: 'on hold in Bullpen' }] }]]);

  workbench.fingerprint = 'two';
  assert.deepEqual(await sent(), [['/api/preflight/invalidate', { cause: 'permission', all: true }]]);
});

test('BULLPEN-700: a failed send is recorded and sent again, never marked sent', async () => {
  const { errors, workbench, check, sent } = bullpen();
  workbench.up = false;
  check('POUR-1', SUPPORTED);
  assert.deepEqual(await sent(), []);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? '', /preflight not posted/);
  workbench.up = true;
  assert.equal((await sent()).length, 1);
});
