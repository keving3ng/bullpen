import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createSupervisorShareReporter } from './supervisor-share.js';
import type { SupervisorShareRow } from './supervisor-share.js';

test('BULLPEN-498: the supervisor.ts share covers non-merge commits and is reported once a day', async () => {
  const posted: SupervisorShareRow[][] = [];
  const commit = (sha: string, parents = 1): object => ({ sha, parents: Array.from({ length: parents }, () => ({})) });
  const report = createSupervisorShareReporter({
    db: openDatabase(':memory:'),
    redactor: new Redactor(),
    now: () => new Date('2026-03-09T12:00:00Z'),
    fetch: async (url) => new Response(JSON.stringify(String(url).includes('path=') ? [commit('a'), commit('m', 2)] : [commit('a'), commit('m', 2), commit('b')])),
    slug: { owner: 'o', repo: 'r' },
    token: async () => 'token-value',
    post: async (rows) => { posted.push(rows); },
  });
  await report();
  await report();
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0]?.map((row) => row.day), ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08']);
  assert.deepEqual(posted[0]?.[0]?.detail, { commits: 2, touches: 1, head: 'a', newest_read: 100 });
});
