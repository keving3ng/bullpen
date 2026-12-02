import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirective, getDirective, proposeStandingDirective, seedDirectiveZero } from './directives.js';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';
import { createTelegram } from './telegram.js';
import type { OwnerMessage } from './telegram.js';

const OWNER = 42;

function setup(): { db: ReturnType<typeof openDatabase>; redactor: Redactor } {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  return { db, redactor: new Redactor() };
}

test('/approve activates an inactive directive, logs an answer event and confirms', () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, 'Keep deps patched');
  const reply = handleOwnerCommand(db, redactor, `/approve ${proposed.id}`);
  assert.equal(reply, `Standing rule #${proposed.id} is active.`);
  assert.equal(getDirective(db, proposed.id)?.active, true);
  const answer = listEvents(db, 0, 10).find((event) => event.kind === 'answer');
  assert.equal(answer?.actor, 'kevin');
  assert.equal(answer?.directive, proposed.id);
  assert.deepEqual(answer?.payload, { command: 'approve', directiveId: proposed.id });
});

test('/approve of an unknown id or an already active directive gets a short reply and changes nothing', () => {
  const { db, redactor } = setup();
  assert.equal(handleOwnerCommand(db, redactor, '/approve 99'), 'No directive #99.');
  const active = createDirective(db, 'direct', 'x');
  assert.equal(handleOwnerCommand(db, redactor, `/approve ${active.id}`), `Directive #${active.id} is already active.`);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
});

test('/revoke deactivates a directive; #0 cannot be revoked; unknown and inactive ids get short replies', () => {
  const { db, redactor } = setup();
  const active = createDirective(db, 'direct', 'x');
  assert.equal(handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is revoked.`);
  assert.equal(getDirective(db, active.id)?.active, false);
  assert.equal(handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is already inactive.`);
  assert.equal(handleOwnerCommand(db, redactor, '/revoke 0'), 'Directive #0 cannot be revoked.');
  assert.equal(getDirective(db, 0)?.active, true);
  assert.equal(handleOwnerCommand(db, redactor, '/revoke 77'), 'No directive #77.');
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => event.payload), [{ command: 'revoke', directiveId: active.id }]);
});

test('only an exact command matches; everything else goes to Leon', () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, 'x');
  for (const text of [
    `please /approve ${proposed.id}`, `/approve ${proposed.id} now`, `/approve  ${proposed.id}`, `/approve #${proposed.id}`,
    `/APPROVE ${proposed.id}`, ` /approve ${proposed.id}`, '/approve', '/approve 99999999999999999999', 'hello',
  ]) {
    assert.equal(handleOwnerCommand(db, redactor, text), text === '/approve 99999999999999999999' ? 'No directive #99999999999999999999.' : undefined, text);
  }
  assert.equal(getDirective(db, proposed.id)?.active, false);
});

test('a non-owner /approve never reaches the command handler (existing Telegram owner gate)', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, 'x');
  const updates = [
    { update_id: 1, message: { message_id: 10, from: { id: 99 }, chat: { type: 'private' }, text: `/approve ${proposed.id}` } },
  ];
  const fakeFetch = (async () => new Response(JSON.stringify({ ok: true, result: updates }))) as typeof fetch;
  const replies: string[] = [];
  const telegram = createTelegram({
    token: 't',
    ownerId: OWNER,
    fetch: fakeFetch,
    onMessage: async (message: OwnerMessage) => {
      const reply = handleOwnerCommand(db, redactor, message.text);
      if (reply !== undefined) replies.push(reply);
    },
    log: () => undefined,
  });
  await telegram.pollOnce();
  assert.deepEqual(replies, []);
  assert.equal(getDirective(db, proposed.id)?.active, false);
});
