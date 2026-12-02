import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDispatch, createDirective, getDirective, proposeStandingDirective, seedDirectiveZero } from './directives.js';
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

test('/approve activates an inactive directive, logs an answer event and confirms with the rule text', () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'Keep deps patched');
  const reply = handleOwnerCommand(db, redactor, `/approve ${proposed.id}`);
  assert.equal(reply, `Standing rule #${proposed.id} is active: "Keep deps patched"`);
  assert.equal(getDirective(db, proposed.id)?.active, true);
  const answer = listEvents(db, 0, 10).find((event) => event.kind === 'answer');
  assert.equal(answer?.actor, 'kevin');
  assert.equal(answer?.directive, proposed.id);
  assert.deepEqual(answer?.payload, { command: 'approve', directiveId: proposed.id });
});

test('the /approve reply collapses newlines and quotes in the rule text and caps it', () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, `Deploy "now"\nand ${'x'.repeat(400)}`);
  const reply = handleOwnerCommand(db, redactor, `/approve ${proposed.id}`) ?? '';
  assert.ok(!reply.includes('\n'));
  assert.ok(reply.startsWith(`Standing rule #${proposed.id} is active: "Deploy 'now' and xxx`), reply);
  const quoted = reply.slice(reply.indexOf('"') + 1, -1);
  assert.equal(quoted.length, 300);
  assert.ok(quoted.endsWith('…'));
  assert.equal(quoted.includes('"'), false);
});

test('/approve of an unknown id or an already active directive gets a short reply and changes nothing', () => {
  const { db, redactor } = setup();
  assert.equal(handleOwnerCommand(db, redactor, '/approve 99'), 'No directive #99.');
  const active = createDirective(db, redactor, 'direct', 'x');
  assert.equal(handleOwnerCommand(db, redactor, `/approve ${active.id}`), `Directive #${active.id} is already active.`);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
});

test('/revoke deactivates a directive; unknown and inactive ids get short replies', () => {
  const { db, redactor } = setup();
  const active = createDirective(db, redactor, 'direct', 'x');
  assert.equal(handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is revoked. Reply /approve ${active.id} to restore it.`);
  assert.equal(getDirective(db, active.id)?.active, false);
  assert.equal(handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is already inactive.`);
  assert.equal(handleOwnerCommand(db, redactor, '/revoke 77'), 'No directive #77.');
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => event.payload), [{ command: 'revoke', directiveId: active.id }]);
});

test('kill switch: /revoke 0 pauses the Ready-queue authority and /approve 0 restores it', () => {
  const { db, redactor } = setup();
  assert.equal(handleOwnerCommand(db, redactor, '/revoke 0'), 'Directive #0 is revoked. Reply /approve 0 to restore it.');
  assert.equal(getDirective(db, 0)?.active, false);
  const guard = checkDispatch(db, { project: 'overpour', ticket: 'T-1', directiveId: 0, knownProjects: ['overpour'] });
  assert.deepEqual(guard, { ok: false, reason: 'inactive_directive' });
  seedDirectiveZero(db);
  assert.equal(getDirective(db, 0)?.active, false, 'a restart must not silently restore #0');
  assert.equal(handleOwnerCommand(db, redactor, '/approve 0'), 'Standing rule #0 is active: "Work the Ready queue"');
  assert.equal(getDirective(db, 0)?.active, true);
});

const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';

test('near-miss /approve and /revoke commands get the exact syntax and change nothing', () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'x');
  for (const text of [
    `/approve ${proposed.id} now`, `/approve  ${proposed.id}`, `/approve #${proposed.id}`, `/APPROVE ${proposed.id}`,
    ` /approve ${proposed.id}`, '/approve', '/approved 1', '/revoke', '/revoke all', `/Revoke ${proposed.id}`,
  ]) {
    assert.equal(handleOwnerCommand(db, redactor, text), SYNTAX_REPLY, text);
  }
  assert.equal(getDirective(db, proposed.id)?.active, false);
});

test('messages that do not start with a command go to Leon; an oversized exact id is unknown', () => {
  const { db, redactor } = setup();
  assert.equal(handleOwnerCommand(db, redactor, 'please /approve 1'), undefined);
  assert.equal(handleOwnerCommand(db, redactor, 'hello'), undefined);
  assert.equal(handleOwnerCommand(db, redactor, '/approve 99999999999999999999'), 'No directive #99999999999999999999.');
});

test('a non-owner /approve never reaches the command handler (existing Telegram owner gate)', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'x');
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
