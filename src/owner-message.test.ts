import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaptureHandler } from './capture.js';
import type { OwnerMessageRecord, WorkbenchClient } from './clients/workbench.js';
import { recordingOwnerMessage } from './owner-message.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import { createTelegram } from './telegram.js';

const SENT = '2026-12-28T10:00:00.000Z';
const TOKEN = `ghp_${'a'.repeat(36)}`;
const ticket = { id: 'JEM-1', projectId: 'jem', title: '', description: '', acceptance: '', status: 'needs_spec', version: 1, labels: ['capture'], externalSource: true, priority: 2, createdBy: '' };

function setup(failures = 0) {
  const db = openDatabase(':memory:');
  const comments: [string, unknown][] = [];
  let left = failures;
  const fake: Pick<WorkbenchClient, 'createTicket' | 'comment' | 'getTicket' | 'updateTicket'> = {
    createTicket: async () => ticket,
    getTicket: async () => ticket,
    updateTicket: async () => ticket,
    comment: async (_id, text, shape) => {
      if (left-- > 0) throw new Error('down');
      comments.push([text, shape?.type]);
    },
  };
  const workbench = recordingOwnerMessage(fake as WorkbenchClient, db, new Redactor(), () => new Date(SENT));
  const file = (ownerMessage?: OwnerMessageRecord) => workbench.createTicket({ projectId: 'jem', title: 't', description: '', acceptance: '', labels: [], status: 'ready', idempotencyKey: 'k', ...(ownerMessage === undefined ? {} : { ownerMessage }) });
  return { db, workbench, comments, file };
}

const said = (text?: string): OwnerMessageRecord => ({ messageId: 7, sentAt: SENT, form: 'typed', ...(text === undefined ? {} : { text }) });
const NAME = `Telegram message 7, sent ${SENT}`;

test('BULLPEN-696: a ticket records the owner message word for word, or says why it has none', async () => {
  const cases: [string, OwnerMessageRecord | undefined, [string, string | undefined]][] = [
    ['typed', said('fix the  timer\nplease'), [`Owner message, word for word (${NAME}, typed):\nfix the  timer\nplease`, 'note']],
    ['no message behind it', undefined, ['No owner message: this ticket was not filed from a message Kevin sent.', undefined]],
    ['unreadable', said(), [`Owner message could not be read (${NAME}, typed).`, 'note']],
    ['empty', said(' '), [`Owner message had no words (${NAME}, typed).`, 'note']],
    ['token', said(`use ${TOKEN}`), [`Owner message, word for word (${NAME}, typed):\nuse [redacted]`, 'note']],
    ['password', said('password=abcdefghijklmnop1234'), [`Owner message not copied, it matches a secret pattern (${NAME}, typed).`, 'note']],
  ];
  for (const [name, message, expected] of cases) {
    const t = setup();
    await t.file(message);
    await t.file(message);
    assert.deepEqual(t.comments, [expected], name);
  }
});

test('BULLPEN-696: a failed save still files the ticket and says so on it', async () => {
  const t = setup(1);
  assert.equal((await t.file(said('fix it'))).id, 'JEM-1');
  assert.deepEqual(t.comments, [[`Owner message could not be saved on this ticket (${NAME}).`, 'note']]);
  const silent = setup(2);
  assert.equal((await silent.file(said('fix it'))).id, 'JEM-1');
  assert.equal(silent.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'error'").get()?.['n'], 2);
});

test('BULLPEN-696: a Telegram capture keeps the whole message and its send time', async () => {
  const t = setup();
  const capture = createCaptureHandler({
    db: t.db,
    redactor: new Redactor(),
    isProtected: () => false,
    projects: [{ name: 'jem', workbenchProject: 'jem', kind: 'code', repo: 'r', testCommand: [], deploy: { kind: 'none' } }],
    workbench: t.workbench,
    attach: async () => ({ id: 'ART-1' }),
    download: async () => new Uint8Array(),
    notify: async () => 'sent',
  });
  const update = { update_id: 1, message: { message_id: 7, date: Date.parse(SENT) / 1000, from: { id: 42 }, chat: { type: 'private' }, text: 'Task for jem: fix the timer' } };
  const telegram = createTelegram({ token: 't', ownerId: 42, fetch: async () => new Response(JSON.stringify({ ok: true, result: [update] })), onMessage: async (message) => void (await capture.message(message)), log: () => {} });
  await telegram.pollOnce();
  assert.deepEqual(t.comments, [[`Owner message, word for word (${NAME}, typed):\nTask for jem: fix the timer`, 'note']]);
});
