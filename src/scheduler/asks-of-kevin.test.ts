import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainMessage } from '../messaging/plain-refs.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { asksRows, createAsksReporter } from './asks-of-kevin.js';
import type { AsksRow } from './asks-of-kevin.js';

const PREFIXES = ['APP'];
const NOW = new Date('2026-03-10T12:00:00Z');
type Db = ReturnType<typeof openDatabase>;

function ask(db: Db, actor: string, ticket: string | undefined, payload: Record<string, unknown>): string {
  return `ask:${appendEvent(db, new Redactor(), { actor, kind: 'ask', payload, ...(ticket === undefined ? {} : { ticket }) })}`;
}

function notice(db: Db, ts: string, kind: string, ref: string | null, text: string, sent = 1): void {
  db.prepare('INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, ?, ?, ?, 0, ?)').run(ts, kind, ref, sent, text);
}

function reported(rows: AsksRow[], source: string, day: string): [number | null, string[]] | undefined {
  const row = rows.find((candidate) => candidate.metric === `asks_raw_${source}` && candidate.day === day);
  return row && [row.value, row.detail.asks.map((entry) => `${entry.category} ${entry.tickets.join(',')}`.trim())];
}

test('BULLPEN-584: each ask that reached Kevin counts once, under who asked, with no question text', () => {
  const db = openDatabase(':memory:');
  notice(db, '2026-03-01T09:00:00.000Z', 'brief', null, 'Morning');
  const price = ask(db, 'leon', 'APP-1', { question: 'Which price should the page show?' });
  const again = ask(db, 'leon', 'APP-1', { question: 'Which price should the page show?' });
  const waiting = ask(db, 'leon', 'APP-2', { question: 'Which colour?' });
  ask(db, 'leon', undefined, { question: 'a / b', series: [{ question: 'May I close APP-3 with src/app.ts as it is? ' }, { question: 'Can you paste the log for APP-4?' }] });
  ask(db, 'leon', undefined, { question: 'Start them?', overrideTickets: ['APP-9'] });
  const other = ask(db, 'leon', 'APP-1', { question: 'Which name should the shop have?' });
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-03-01', 'leon', 'ask', '{broken')").run();
  const release = ask(db, 'release', undefined, { question: 'Release APP-5 now?' });
  db.prepare("UPDATE events SET ts = '2026-03-03T09:00:00.000Z'").run();
  notice(db, '2026-03-04T09:00:00.000Z', 'question', price, 'shown');
  notice(db, '2026-03-05T09:00:00.000Z', 'question', again, 'shown');
  notice(db, '2026-03-05T09:01:00.000Z', 'question', waiting, 'queued only', 0);
  notice(db, '2026-03-05T09:02:00.000Z', 'question', null, plainMessage('Question 1 of 2\nMay I close APP-3 with src/app.ts as it is? '));
  notice(db, '2026-03-05T09:02:30.000Z', 'question', null, 'The budget is used up. Nothing to do unless you want more');
  notice(db, '2026-03-05T09:02:40.000Z', 'question', other, 'shown');
  notice(db, '2026-03-05T09:03:00.000Z', 'question', release, 'shown');
  notice(db, '2026-03-05T09:04:00.000Z', 'approval_request', 'start-list:bullpen', 'To start one, type its line:\nstart APP-6 (Follow up APP-2: keep UTF-8 names)\nstart APP-7 (Two)');
  notice(db, '2026-03-06T09:04:00.000Z', 'approval_request', 'start-list:bullpen', 'To start one, type its line:\nstart APP-6 (One)\nstart APP-8 (New)');
  notice(db, '2026-03-05T09:05:00.000Z', 'approval_request', 'selfdeploy:9', 'Approve in Keg Stamper');
  const rows = asksRows(db, NOW, PREFIXES);
  assert.deepEqual(reported(rows, 'leon', '2026-03-04'), [1, ['decision APP-1']]);
  assert.deepEqual(reported(rows, 'leon', '2026-03-05'), [3, ['closing APP-3', 'manual_step APP-4', 'decision APP-1']], 'a repeat and a question he never saw do not count');
  assert.deepEqual(reported(rows, 'bullpen', '2026-03-05'), [3, ['approval APP-5', 'approval APP-6', 'approval APP-7']], 'a release approval belongs to Keg Stamper');
  assert.deepEqual(reported(rows, 'bullpen', '2026-03-06'), [1, ['approval APP-8']]);
  assert.deepEqual(reported(rows, 'leon', '2026-03-01'), [null, []], 'a day before full records is unknown, not zero');
  assert.equal(reported(rows, 'leon', '2026-03-10'), undefined, 'today is not finished');
  assert.doesNotMatch(JSON.stringify(rows), /price|colour|paste/);
});

test('BULLPEN-584: Keg Stamper counts release approvals and the starts Kevin tapped, not the ones Keg approved by rule', () => {
  const db = openDatabase(':memory:');
  const deploy = db.prepare('INSERT INTO self_deploy_outcomes (id, created_at, state, deployed, asked_kevin) VALUES (?, ?, ?, 1, ?)');
  deploy.run('a', '2026-03-01T09:00:00.000Z', 'succeeded', 0);
  deploy.run('b', '2026-03-04T09:00:00.000Z', 'succeeded', 1);
  const start = db.prepare('INSERT INTO ticket_starts (id, ticket, fingerprint, requested_at) VALUES (?, ?, ?, ?)');
  for (const [id, ticket, day, state, decidedBy] of [
    ['s1', 'APP-1', '2026-03-04', 'approved', 'kevin:keg-stamper'],
    ['s2', 'APP-2', '2026-03-04', 'approved', 'auto'],
    ['s3', 'APP-3', '2026-03-05', 'approved', undefined],
    ['s4', 'APP-4', '2026-03-06', 'denied', undefined],
    ['s5', 'APP-5', '2026-03-06', 'approved', 'kevin:keg-stamper'],
    ['s6', 'APP-6', '2026-03-07', 'asked', undefined],
  ] as const) {
    start.run(id, ticket, 'f', `${day}T10:00:00.000Z`);
    appendEvent(db, new Redactor(), { actor: 'ticket-starts', kind: 'ticket_start', ticket, payload: { request: id, state: 'asked' } });
    if (state !== 'asked') appendEvent(db, new Redactor(), { actor: 'ticket-starts', kind: 'ticket_start', ticket, payload: { request: id, state, decidedBy } });
  }
  const rows = asksRows(db, NOW, PREFIXES);
  assert.deepEqual(reported(rows, 'keg_stamper', '2026-03-04'), [2, ['approval', 'approval APP-1']]);
  assert.deepEqual(reported(rows, 'keg_stamper', '2026-03-05'), [null, []], 'BULLPEN-585: a start with no record of who approved it makes the day unknown, not zero');
  assert.deepEqual(reported(rows, 'keg_stamper', '2026-03-06'), [null, ['approval APP-5']], 'BULLPEN-585: a denial with no record of who denied it makes the day unknown, not partial');
  assert.deepEqual(reported(rows, 'keg_stamper', '2026-03-07'), [0, []], 'a start nobody answered yet hides no tap');
});

test('BULLPEN-584: an ask repeated every day stays one ask, whichever day the report is made', () => {
  const db = openDatabase(':memory:');
  const daily = ask(db, 'leon', 'APP-1', { question: 'Which price should the page show?' });
  const at = (day: number): string => new Date(Date.UTC(2026, 0, day, 9)).toISOString();
  notice(db, at(1), 'brief', null, 'Morning');
  for (let day = 5; day <= 30; day += 1) notice(db, at(day), 'question', daily, 'shown');
  for (const madeOn of [20, 40, 43]) {
    const counted = asksRows(db, new Date(at(madeOn)), PREFIXES).filter((row) => row.metric === 'asks_raw_leon' && (row.value ?? 0) > 0);
    assert.deepEqual(counted.map((row) => row.day), madeOn === 20 ? ['2026-01-05'] : [], String(madeOn));
  }
});

test('BULLPEN-584: the report goes out once a day and is tried again after a failed post', async () => {
  const db = openDatabase(':memory:');
  let fails = true;
  let posts = 0;
  const report = createAsksReporter({ db, redactor: new Redactor(), projects: [], now: () => NOW, post: async () => {
    if (fails) throw new Error('Workbench is away');
    posts += 1;
  } });
  await report();
  fails = false;
  await report();
  await report();
  assert.equal(posts, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'error'").get()?.['n'], 1);
});
