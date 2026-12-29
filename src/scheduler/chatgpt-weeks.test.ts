import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { saveReading } from '../usage/chatgpt-meter.js';
import { createChatgptWeekReporter, type ChatgptWeekRow } from './chatgpt-weeks.js';

test('BULLPEN-597: an ended ChatGPT week is reported once on its own OKR lines, and a refusal is logged once', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = new Date('2027-01-03T04:00:00Z');
  let refuses = true;
  const posted: ChatgptWeekRow[][] = [];
  const report = createChatgptWeekReporter({
    db, redactor: new Redactor(), now: () => now,
    post: async (rows) => {
      if (refuses) throw new Error('unknown metric');
      posted.push(rows);
    },
  });
  const resetsAt = Date.parse('2027-01-03T05:00:00Z') / 1000;
  saveReading(db, { weekUsed: 72, weekResetsAt: resetsAt, windowUsed: 5, windowResetsAt: resetsAt, usageAllowed: true, hasCredits: false }, now);
  const errors = (): number => db.prepare("SELECT id FROM events WHERE kind = 'error'").all().length;
  await report();
  assert.equal(errors(), 0, 'nothing is posted before a week ends');
  now = new Date('2027-01-03T06:00:00Z');
  await report();
  await report();
  assert.equal(errors(), 1);
  refuses = false;
  await report();
  await report();
  const detail = { reset_at: '2027-01-03T05:00:00.000Z', last_read_at: '2027-01-03T04:00:00.000Z', last_used_pct: 72, held_back_points: 10 };
  assert.deepEqual(posted, [[
    { metric: 'chatgpt_week_used_pct', day: '2027-01-03', value: 72, detail },
    { metric: 'chatgpt_week_unused_points', day: '2027-01-03', value: 28, detail },
  ]]);
});
