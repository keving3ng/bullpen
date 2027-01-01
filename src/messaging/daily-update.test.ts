import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { appendEvent, listEvents } from '../store/events.js';
import { latestReport } from '../store/report-details.js';
import type { Job } from '../store/jobs.js';
import { createBriefRunner, createDigestRunner } from './brief.js';
import { createNotifier } from './notifier.js';
import type { Notifier } from './notifier.js';
import { SendFailure } from './send-failure.js';
import type { JobRunResult } from '../scheduler/scheduler.js';

const TZ = 'America/Toronto';
const TUESDAY = new Date('2026-12-01T13:00:00Z');
const WEDNESDAY = new Date('2026-12-02T13:00:00Z');
const BRIEF_BUTTONS = ['dq:ready', 'dq:notices'];

interface Message {
  text: string;
  buttons: string[];
}

function chatHarness(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chat = new Map<number, Message>();
  const redactor = new Redactor();
  let nextId = 100;
  let now = TUESDAY;
  let down = false;
  const start = () => {
    const db = openDatabase(join(dir, 'bullpen.db'));
    const notifier = createNotifier({
      db, redactor, tz: TZ, now: () => now, decisionQueue: true, newsletter: true,
      send: async (text, opts) => {
        if (down) throw new SendFailure('Telegram HTTP 502', true, 0);
        const id = nextId++;
        chat.set(id, { text, buttons: (opts.buttons ?? []).map((button) => button.data) });
        return [id];
      },
      edit: async (id, text, opts) => {
        chat.set(id, { text, buttons: (opts.buttons ?? []).map((button) => button.data) });
      },
      remove: async (id) => {
        chat.delete(id);
      },
      setButtons: async (id, buttons) => {
        const message = chat.get(id);
        if (message !== undefined) message.buttons = buttons.map((button) => button.data);
      },
    });
    const deps = { db, redactor, notifier, newsletter: true, tz: TZ, now: () => now, readyCount: async () => 0, missingKegTokens: async () => [] };
    const run = createBriefRunner(deps);
    const digest = (fireAt: Date): Promise<JobRunResult> => createDigestRunner(deps)({ ...job(undefined), name: 'weekly-digest', kind: 'digest' }, fireAt);
    const brief = (fireAt: Date): Promise<JobRunResult> => run(job(undefined), fireAt);
    const ask = (text: string): Promise<string> => notifier.notify({ kind: 'question', text, buttons: [{ label: 'Yes', data: `ask:${nextId}:0` }] });
    return { db, notifier, brief, digest, ask };
  };
  const texts = (): string[] => [...chat.values()].map((message) => message.text);
  return { chat, texts, redactor, start, setNow: (at: Date) => { now = at; }, setDown: (value: boolean) => { down = value; } };
}

function job(lastFireAt: string | undefined): Job {
  return { id: 1, name: 'morning-brief', kind: 'brief', schedule: '', prompt: '', delivery: 'telegram', active: true, directiveId: undefined, lastFireAt };
}

test('BULLPEN-491: the morning brief is the one daily message and carries the waiting decisions; a restart before the report was stored sends nothing twice', async (t) => {
  const h = chatHarness(t);
  const first = h.start();
  await first.ask('Buy the second disk?');
  assert.equal(await first.brief(TUESDAY), 'ok');
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  const posted = h.chat.get(100);
  assert.match(posted?.text ?? '', /^Yesterday: .*\n1 decision waiting\.$/);
  assert.deepEqual(posted?.buttons, BRIEF_BUTTONS);
  first.db.prepare('DELETE FROM report_details').run();
  first.db.close();
  h.setNow(new Date('2026-12-01T14:30:00Z'));
  const second = h.start();
  await second.notifier.resendPending();
  assert.equal(await second.brief(TUESDAY), 'ok');
  await second.notifier.resendPending();
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  assert.equal(latestReport(second.db, 'brief')?.at, TUESDAY.toISOString());
  await second.notifier.queueTap('dq:ready', 100);
  assert.equal(h.chat.get(101)?.text, 'Buy the second disk?');
});

test('BULLPEN-491: a brief that Telegram refused at 08:00 is sent once after a restart, with the decisions on it', async (t) => {
  const h = chatHarness(t);
  const first = h.start();
  await first.ask('Buy the second disk?');
  h.setDown(true);
  assert.equal(await first.brief(TUESDAY), 'ok');
  assert.equal(h.chat.size, 0);
  first.db.close();
  h.setDown(false);
  h.setNow(new Date('2026-12-01T13:10:00Z'));
  const second = h.start();
  await second.notifier.resendPending();
  await second.notifier.resendPending();
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  assert.match(h.texts()[0] ?? '', /^Yesterday: .*\n1 decision waiting\.$/);
});

test('BULLPEN-491: the brief text survives an emptied queue, later questions only edit it, and the next brief keeps it in the chat', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  await app.ask('Buy the second disk?');
  await app.brief(TUESDAY);
  const lead = (h.texts()[0] ?? '').split('\n')[0];
  await app.notifier.queueTap('dq:ready', 100);
  app.notifier.markAnswered(101);
  await app.notifier.resendPending();
  assert.equal(h.chat.get(100)?.text, lead);
  h.setNow(new Date('2026-12-01T13:40:00Z'));
  await app.ask('Publish the demo?');
  await app.notifier.resendPending();
  assert.equal(h.chat.size, 2, h.texts().join('\n---\n'));
  assert.match(h.chat.get(100)?.text ?? '', /waiting|after the open one|left/);
  h.setNow(WEDNESDAY);
  await app.brief(WEDNESDAY);
  assert.equal(h.chat.size, 3, h.texts().join('\n---\n'));
  assert.ok((h.chat.get(100)?.text ?? '').startsWith(lead ?? ''));
  assert.deepEqual(h.chat.get(100)?.buttons, []);
});

test('BULLPEN-491: a published document and what broke each appear in exactly one brief', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  h.setNow(new Date('2026-12-01T12:00:00Z'));
  app.db.prepare("INSERT INTO published_documents (doc_id, project, title, published_at) VALUES ('DOC-1', 'pour', 'Map plan', ?)").run('2026-12-01T12:00:00.000Z');
  await app.notifier.notify({ kind: 'exception', ref: 'run:POUR-3', tickets: [{ id: 'POUR-3' }], text: 'The run failed.' });
  h.setNow(TUESDAY);
  await app.brief(TUESDAY);
  h.setNow(WEDNESDAY);
  await app.brief(WEDNESDAY);
  const [tuesday, wednesday] = h.texts();
  assert.match(tuesday ?? '', /^Published since yesterday: 1 document: Map plan\.$/m);
  assert.match(tuesday ?? '', /^Broke: The run failed\.$/m);
  assert.doesNotMatch(wednesday ?? '', /Published|Broke/);
});

test('BULLPEN-502: a scheduled job reply is sent at its set time, weekends included, and does not wait for the brief', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  h.setNow(new Date('2026-12-05T12:00:00Z'));
  assert.equal(await app.notifier.notify({ kind: 'command_reply', message: 'prompt_job.reply', text: 'Water the plants today.' }), 'sent');
  assert.match(h.texts()[0] ?? '', /Water the plants today\./);
});

test('BULLPEN-582: on Sunday the weekly digest is the one message and carries the waiting decisions', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  app.db.prepare("INSERT INTO jobs (name, schedule, prompt, delivery, active, kind) VALUES ('weekly-digest', 'days sun 08:00', '', 'telegram', 1, 'digest')").run();
  const sunday = new Date('2026-12-06T13:00:00Z');
  h.setNow(new Date('2026-12-06T11:00:00Z'));
  await app.ask('Buy the second disk?');
  h.setNow(new Date('2026-12-06T13:06:00Z'));
  await app.notifier.resendPending();
  assert.equal(h.chat.size, 0);
  assert.equal(await app.digest(sunday), 'ok');
  app.db.prepare("UPDATE jobs SET last_fire_at = ?").run(sunday.toISOString());
  await app.notifier.resendPending();
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  assert.match(h.texts()[0] ?? '', /^Weekly digest\.[^]*\n1 decision waiting\.$/);
  assert.doesNotMatch(h.texts()[0] ?? '', /Nothing needs you/);
  assert.deepEqual(h.chat.get(100)?.buttons, BRIEF_BUTTONS);
});

test('BULLPEN-582: the news of a brief Telegram never accepted is in the next brief, once', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  h.setNow(new Date('2026-12-01T12:00:00Z'));
  app.db.prepare("INSERT INTO published_documents (doc_id, project, title, published_at) VALUES ('DOC-1', 'pour', 'Map plan', ?)").run('2026-12-01T12:00:00.000Z');
  await app.notifier.notify({ kind: 'exception', ref: 'run:POUR-3', tickets: [{ id: 'POUR-3' }], text: 'The run failed.' });
  h.setDown(true);
  h.setNow(TUESDAY);
  await app.brief(TUESDAY);
  h.setDown(false);
  h.setNow(WEDNESDAY);
  await app.brief(WEDNESDAY);
  h.setNow(new Date('2026-12-03T13:00:00Z'));
  await app.brief(new Date('2026-12-03T13:00:00Z'));
  const [wednesday, thursday] = h.texts();
  assert.match(wednesday ?? '', /run failed[^]*Map plan/);
  assert.doesNotMatch(thursday ?? '', /Published|Broke/);
});

test('BULLPEN-491: no separate Ready message while the brief is still due; it posts once if the brief failed', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  app.db.prepare("INSERT INTO jobs (name, schedule, prompt, delivery, active, kind) VALUES ('morning-brief', 'daily 08:00', '', 'telegram', 1, 'brief')").run();
  h.setNow(new Date('2026-12-01T11:00:00Z'));
  await app.ask('Buy the second disk?');
  h.setNow(new Date('2026-12-01T15:00:00Z'));
  await app.notifier.resendPending();
  assert.equal(h.chat.size, 0);
  app.db.prepare("UPDATE jobs SET last_fire_at = ?, last_status = 'error'").run(TUESDAY.toISOString());
  await app.notifier.resendPending();
  await app.notifier.resendPending();
  assert.deepEqual(h.texts(), ['1 decision waiting.']);
});

test('BULLPEN-491: a question that arrives after a brief with nothing waiting is added to that brief', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  appendEvent(app.db, h.redactor, { actor: 'bullpen', kind: 'run_start', ticket: 'POUR-1', payload: {} });
  await app.brief(TUESDAY);
  await app.ask('Buy the second disk?');
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  assert.deepEqual(h.chat.get(100)?.buttons, BRIEF_BUTTONS);
});

const MINUTE_MS = 60_000;
const errorsAt = (db: DatabaseSync, stage: string): number => listEvents(db, 0, 10_000).filter((event) => event.kind === 'error' && event.payload['stage'] === stage).length;

async function resendEveryMinute(notifier: Pick<Notifier, 'resendPending'>, times: number): Promise<number> {
  let failures = 0;
  for (let count = 0; count < times; count += 1) {
    try {
      await notifier.resendPending();
    } catch {
      failures += 1;
    }
  }
  return failures;
}

test('BULLPEN-791: a daily update Telegram refuses for 23 hours is given up, and Kevin is told what was lost', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  h.setDown(true);
  await app.brief(TUESDAY);
  await resendEveryMinute(app.notifier, 40);
  h.setNow(new Date(TUESDAY.getTime() + 23 * 60 * MINUTE_MS - 1));
  await resendEveryMinute(app.notifier, 1);
  assert.equal(app.db.prepare('SELECT unsent FROM decision_summary').get()?.['unsent'], 1, 'still trying just before 23 hours are over');
  h.setNow(new Date(TUESDAY.getTime() + 23 * 60 * MINUTE_MS));
  assert.equal(await resendEveryMinute(app.notifier, 1), 1);
  assert.equal(app.db.prepare('SELECT 1 FROM decision_summary').get(), undefined);
  h.setDown(false);
  await app.notifier.resendPending();
  assert.equal(h.chat.size, 1, h.texts().join('\n---\n'));
  assert.match(h.texts()[0] ?? '', /Telegram kept refusing a message, so I stopped sending it[^]*the daily update: Yesterday/);
});

test('BULLPEN-791: the note about waiting decisions is never given up; a day of refusals is recorded, and it goes out when Telegram answers', async (t) => {
  const h = chatHarness(t);
  const app = h.start();
  await app.ask('Buy the second disk?');
  h.setDown(true);
  h.setNow(new Date('2026-12-02T14:00:00Z'));
  assert.equal(await resendEveryMinute(app.notifier, 40), 40);
  h.setNow(new Date(Date.parse('2026-12-03T14:00:00Z') - 1));
  await resendEveryMinute(app.notifier, 1);
  assert.equal(errorsAt(app.db, 'notice_still_trying'), 0, 'not recorded just before a day is over');
  h.setNow(new Date('2026-12-03T14:00:00Z'));
  await resendEveryMinute(app.notifier, 1);
  assert.equal(errorsAt(app.db, 'notice_still_trying'), 1);
  h.setDown(false);
  await app.notifier.resendPending();
  assert.deepEqual(h.texts(), ['1 decision waiting.']);
});
