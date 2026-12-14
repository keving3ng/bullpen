import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleOwnerCommand } from './owner-commands.js';
import { PUSH_MUTE_SYNTAX_REPLY } from './push-mute-command.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import { isPushMuted, listPushMutes, MUTED_PUSH_STAGE, mutedPushCounts } from './store/push-mutes.js';
import { Redactor } from './store/redact.js';
import { digestDetail } from './messaging/brief.js';

function setup(): { db: ReturnType<typeof openDatabase>; send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  return { db, send: async (text) => handleOwnerCommand(db, redactor, text) };
}

test('kegclaude starts muted (BULLPEN-123), and /unmute-pushes stays undone after a reopen of the schema', async () => {
  const s = setup();
  assert.deepEqual(listPushMutes(s.db), ['kegclaude']);
  assert.match(String(await s.send('/unmute-pushes kegclaude')), /on again/);
  assert.equal(isPushMuted(s.db, 'kegclaude'), false);
});

test('/mute-pushes mutes one project, repeats say nothing changed, and the bare command lists them', async () => {
  const s = setup();
  assert.match(String(await s.send('/mute-pushes overpour')), /overpour are muted.*instruction file/);
  assert.match(String(await s.send('/mute-pushes overpour')), /already muted/);
  assert.equal(await s.send('/mute-pushes'), 'Outside-push alerts are muted for: kegclaude, overpour.');
  assert.match(String(await s.send('/unmute-pushes nothing')), /was not muted/);
});

test('a malformed mute command gets the syntax reply', async () => {
  const s = setup();
  assert.equal(await s.send('/mute-pushes a b'), PUSH_MUTE_SYNTAX_REPLY);
  assert.equal(await s.send('/unmute-pushes'), PUSH_MUTE_SYNTAX_REPLY);
});

test('muted pushes are counted per project and shown in the weekly digest', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  for (let i = 0; i < 3; i += 1) appendEvent(db, redactor, { actor: 'bullpen', kind: 'warn', project: 'kegclaude', payload: { stage: MUTED_PUSH_STAGE } });
  const since = new Date('2000-01-01T00:00:00Z');
  assert.equal(mutedPushCounts(db, since, new Date('2100-01-01T00:00:00Z')).get('kegclaude'), 3);
  const text = digestDetail({ db, since, now: new Date('2100-01-01T00:00:00Z'), tz: 'America/Toronto', readings: [], overflowUsd: 0 });
  assert.match(text, /3 outside pushes to kegclaude, muted\./);
});
