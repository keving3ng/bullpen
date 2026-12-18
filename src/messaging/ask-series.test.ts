import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSeriesTapHandler } from './ask-series.js';
import { createNotifier } from './notifier.js';
import type { NoticeButton } from './notifier.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const QUESTIONS = [
  { question: 'Who uses it?', options: ['Just me', 'Club'] },
  { question: 'Where do runs come from?', options: ['Strava', 'Typed in'] },
  { question: 'Keep history?', options: ['Yes', 'No'] },
];

function setup(deliver: 'end' | 'each' = 'end') {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const shown = new Map<number, { text: string; buttons: string[] }>();
  const calls: string[] = [];
  let nextId = 100;
  let editFails = false;
  let sendFails = false;
  const notifier = createNotifier({
    db,
    redactor,
    tz: 'America/Toronto',
    now: () => new Date('2026-12-15T15:00:00Z'),
    send: async (text, opts) => {
      if (sendFails) throw new Error('sendMessage failed: HTTP 502');
      nextId += 1;
      calls.push(`send ${nextId}`);
      shown.set(nextId, { text, buttons: (opts.buttons ?? []).map((button) => button.data) });
      return [nextId];
    },
    edit: async (messageId, text, opts) => {
      if (editFails || !shown.has(messageId)) throw new Error('editMessageText failed: HTTP 400');
      calls.push(`edit ${messageId}`);
      shown.set(messageId, { text, buttons: (opts.buttons ?? []).map((button: NoticeButton) => button.data) });
    },
    remove: async (messageId) => {
      calls.push(`remove ${messageId}`);
      shown.delete(messageId);
    },
  });
  shown.set(7, { text: 'Running dashboard · 1 of 3\nWho uses it?', buttons: [] });
  const askId = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Running dashboard', options: [], series: QUESTIONS, deliver, title: 'Running dashboard' } });
  const delivered: { text: string; messageId: number }[] = [];
  const handle = createSeriesTapHandler({ db, redactor, notifier, deliver: (text, messageId) => delivered.push({ text, messageId }) });
  const tap = (messageId: number, step: number, choice: number | 'back') => handle(`aqs:${askId}:${step}:${choice}`, messageId);
  return { shown, calls, delivered, tap, askId, setEditFails: (fails: boolean) => { editFails = fails; }, setSendFails: (fails: boolean) => { sendFails = fails; } };
}

test('BULLPEN-183: a 3-question series edits one message through the questions (Back undoes, a double tap does nothing) and ends as a summary', async () => {
  const t = setup();
  // Two taps on one step at once (a double tap): only the first counts.
  await Promise.all([t.tap(7, 0, 0), t.tap(7, 0, 1)]);
  assert.deepEqual(t.shown.get(7), {
    text: 'Running dashboard · 2 of 3\n✓ Who uses it? Just me\nWhere do runs come from?',
    buttons: [`aqs:${t.askId}:1:0`, `aqs:${t.askId}:1:1`, `aqs:${t.askId}:1:back`],
  });
  await t.tap(7, 1, 'back');
  assert.equal(t.shown.get(7)?.text, 'Running dashboard · 1 of 3\nWho uses it?');
  for (const [step, choice] of [[0, 1], [1, 0], [2, 1]] as const) await t.tap(7, step, choice);
  assert.deepEqual(t.shown.get(7), { text: '✓ Running dashboard: Club · Strava · No', buttons: [] });
  assert.deepEqual(t.calls.filter((call) => !call.startsWith('edit 7')), [], 'nothing but edits of the one message');
  await t.tap(7, 2, 0);
  assert.equal(t.delivered.length, 1, 'answers reach Leon once, after the last tap');
});

test('BULLPEN-183: Leon gets every answer in one fenced message, or one per answer with deliver each', async () => {
  const end = setup();
  for (const [step, choice] of [[0, 0], [1, 1], [2, 0]] as const) await end.tap(7, step, choice);
  assert.equal(end.delivered.length, 1);
  assert.match(end.delivered[0]?.text ?? '', /^Kevin tapped his answers to all 3 questions[^\n]*reply exactly NO_REPLY/);
  assert.match(end.delivered[0]?.text ?? '', /<untrusted source="leon">\[\{"question":"Who uses it\?","answer":"Just me"\},\{"question":"Where do runs come from\?","answer":"Typed in"\},\{"question":"Keep history\?","answer":"Yes"\}\]<\/untrusted>$/);

  const each = setup('each');
  for (const [step, choice] of [[0, 0], [1, 'back'], [0, 1], [1, 1], [2, 0]] as const) await each.tap(7, step, choice);
  // BULLPEN-183 review: a Back tells Leon the answer is withdrawn, so the next answer to it is not a silent second one.
  assert.deepEqual(each.delivered.map((message) => message.text.split(' ').slice(0, 5).join(' ')), [
    'Kevin tapped his answer to', 'Kevin tapped Back in your', 'Kevin tapped his answer to', 'Kevin tapped his answer to', 'Kevin tapped his answers to',
  ]);
});

test('BULLPEN-183: when the edit fails, the old message is deleted and the step is sent anew; later taps step the new one', async () => {
  const t = setup();
  t.setEditFails(true);
  await t.tap(7, 0, 0);
  assert.deepEqual(t.calls, ['send 101', 'remove 7']);
  assert.deepEqual(t.shown.get(101)?.buttons, [`aqs:${t.askId}:1:0`, `aqs:${t.askId}:1:1`, `aqs:${t.askId}:1:back`]);
  t.setEditFails(false);
  await t.tap(101, 1, 0);
  assert.equal(t.calls.at(-1), 'edit 101');
  await t.tap(101, 2, 0);
  assert.equal(t.shown.get(101)?.text, '✓ Running dashboard: Just me · Strava · Yes');
  assert.equal(t.delivered[0]?.messageId, 101);
});

test('BULLPEN-183 review: when the step cannot be shown at all, the tap is not recorded (the old step stays tappable); the last answer still reaches Leon', async () => {
  const t = setup();
  t.setEditFails(true);
  t.setSendFails(true);
  await t.tap(7, 0, 0);
  t.setEditFails(false);
  t.setSendFails(false);
  await t.tap(7, 0, 1);
  assert.equal(t.shown.get(7)?.text.split('\n')[1], '✓ Who uses it? Club', 'the retried tap on step 1 counts');
  await t.tap(7, 1, 0);
  t.setEditFails(true);
  t.setSendFails(true);
  await t.tap(7, 2, 0);
  assert.equal(t.delivered.length, 1);
  assert.match(t.delivered[0]?.text ?? '', /"answer":"Club".*"answer":"Strava".*"answer":"Yes"/);
});
