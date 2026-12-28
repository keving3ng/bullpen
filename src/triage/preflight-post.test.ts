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
  const workbench = { up: true, fingerprint: 'one', refuses: '' };
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!workbench.up) return new Response('{"error":"down"}', { status: 503 });
    if (workbench.refuses !== '' && String(init?.body).includes(workbench.refuses)) return new Response('{"error":"bad"}', { status: 400 });
    posts.push([new URL(String(url)).pathname, JSON.parse(String(init?.body)) as Record<string, unknown>]);
    return new Response('{}');
  };
  const outbox = createWorkbenchOutbox();
  const preflight = connectPreflightPosts({
    db, outbox, poster: createWorkbenchPreflightPoster({ baseUrl: 'http://workbench.test', agent: 'bullpen', fetch, retryDelaysMs: [] }),
    fingerprint: () => workbench.fingerprint, everySeconds: 1_800, now: () => AT, onError: (message) => errors.push(message),
  });
  const check = (ticket: string, result: PreflightResult, at: Date = AT): void => {
    recordVerdict(db, new Redactor(), { ticket, workbenchProject: 'pour', fingerprint: workbench.fingerprint, result, now: at });
  };
  const sent = async (sweep: () => void = () => {}): Promise<[string, Record<string, unknown>][]> => {
    await preflight.around(() => Promise.resolve(sweep()));
    await outbox.flush();
    return posts.splice(0);
  };
  return { db, outbox, posts, errors, workbench, check, sent };
}

test('BULLPEN-700: each preflight result reaches Workbench once per check, with holds, and a config change sends an invalidation first', async () => {
  const { db, outbox, posts, workbench, check, sent } = bullpen();
  check('POUR-1', SUPPORTED);
  await outbox.flush();
  assert.equal(posts.length, 0, 'nothing is sent before the first sweep, while projects are still loading');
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
  let beforeSweep: string[] = [];
  const changed = await sent(() => {
    beforeSweep = posts.map(([path]) => path);
    check('POUR-1', SUPPORTED, new Date(AT.getTime() + 1));
  });
  assert.equal(beforeSweep[0], '/api/preflight/invalidate', 'the invalidation is sent before the sweep takes its check time');
  assert.deepEqual(changed.map(([path]) => path).filter((path) => path.endsWith('invalidate')), ['/api/preflight/invalidate']);
  assert.equal(changed.at(-1)?.[0], '/api/preflight');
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

test('BULLPEN-700: a batch Workbench refuses does not hold back later ones and is not marked sent', async () => {
  const { db, errors, workbench, sent } = bullpen();
  const check = (ticket: string, at: Date): void => {
    recordVerdict(db, new Redactor(), { ticket, workbenchProject: 'pour', fingerprint: 'one', result: SUPPORTED, now: at });
  };
  check('POUR-1', AT);
  check('POUR-2', new Date(AT.getTime() + 1));
  workbench.refuses = 'POUR-1';
  assert.equal((await sent()).length, 1);
  assert.match(errors[0] ?? '', /preflight not posted/);
  workbench.refuses = '';
  assert.equal((await sent()).length, 1);
});
