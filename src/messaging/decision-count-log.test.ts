import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { runDecisionCountLog } from './decision-count-log.js';
import { queueView } from './decision-queue.js';

const MINUTE_MS = 60 * 1000;

test('BULLPEN-615: the log carries only the number of decisions in the queue view, at start, on change and hourly', async (t) => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, state, standalone) VALUES ('2026-12-27T12:00:00.000Z', ?, 'ask:1', 'secret question', '{\"layout\":true}', 'P-7', ?, 0)");
  insert.run('question', 'waiting');
  insert.run('approval_request', 'shown');
  insert.run('question', 'done');
  insert.run('exception', 'logged');

  const lines: string[] = [];
  t.mock.method(console, 'log', (...parts: unknown[]) => { lines.push(parts.join(' ')); });
  const abort = new AbortController();
  let now = Date.parse('2026-12-27T12:00:00.000Z');
  const minutesBetweenChecks = [1, 1, 60, 1];
  const written: number[] = [];
  let checks = 0;
  await runDecisionCountLog({
    db,
    now: () => new Date(now),
    sleep: async () => {
      written.push(lines.length);
      if (checks === 1) insert.run('question', 'waiting');
      const minutes = minutesBetweenChecks[checks];
      checks += 1;
      if (minutes === undefined) abort.abort();
      else now += minutes * MINUTE_MS;
    },
  }, abort.signal, (error) => assert.fail(String(error)));

  const view = queueView(db, new Date(now));
  assert.equal(view.waiting.length + view.open.length, 3);
  assert.deepEqual(written, [1, 1, 2, 3, 3]);
  assert.deepEqual(lines, [2, 3, 3].map((count) => `bullpen: decisions waiting on Kevin: ${count}`));
});
