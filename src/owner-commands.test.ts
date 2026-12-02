import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDispatch, createDirective, getDirective, proposeStandingDirective, seedDirectiveZero, setDirectiveActive } from './directives.js';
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

// ---- /urgent (Task B5) -------------------------------------------------------------------------

const URGENT_SYNTAX_REPLY = 'Use exactly /urgent <id> or /urgent <id> off, for example /urgent 3.';

test('/urgent marks an active directive urgent and /urgent <id> off clears it, each logging an answer', () => {
  const { db, redactor } = setup();
  const directive = createDirective(db, redactor, 'direct', 'Fix prod');
  assert.equal(
    handleOwnerCommand(db, redactor, `/urgent ${directive.id}`),
    `Directive #${directive.id} is urgent: it may use the overflow API key when the subscription window is exhausted.`,
  );
  assert.equal(getDirective(db, directive.id)?.urgent, true);
  assert.equal(
    handleOwnerCommand(db, redactor, `/urgent ${directive.id} off`),
    `Directive #${directive.id} is no longer urgent: it will not use the overflow API key.`,
  );
  assert.equal(getDirective(db, directive.id)?.urgent, false);
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => [event.actor, event.directive, event.payload]), [
    ['kevin', directive.id, { command: 'urgent', directiveId: directive.id }],
    ['kevin', directive.id, { command: 'urgent_off', directiveId: directive.id }],
  ]);
});

test('/urgent needs an active directive; /urgent <id> off works on an inactive one', () => {
  const { db, redactor } = setup();
  assert.equal(handleOwnerCommand(db, redactor, '/urgent 99'), 'No directive #99.');
  assert.equal(handleOwnerCommand(db, redactor, '/urgent 99 off'), 'No directive #99.');
  const proposed = proposeStandingDirective(db, redactor, 'x');
  assert.equal(
    handleOwnerCommand(db, redactor, `/urgent ${proposed.id}`),
    `Directive #${proposed.id} is not active, so it cannot be urgent. Reply /approve ${proposed.id} first.`,
  );
  assert.equal(getDirective(db, proposed.id)?.urgent, false);
  const revoked = createDirective(db, redactor, 'direct', 'y');
  handleOwnerCommand(db, redactor, `/urgent ${revoked.id}`);
  setDirectiveActive(db, revoked.id, false);
  handleOwnerCommand(db, redactor, `/urgent ${revoked.id} off`);
  assert.equal(getDirective(db, revoked.id)?.urgent, false, '/urgent <id> off must clear the flag on an inactive directive');
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 2);
});

test('/urgent near-miss gets syntax reply', () => {
  const { db, redactor } = setup();
  const directive = createDirective(db, redactor, 'direct', 'Fix prod');
  for (const text of [
    `/urgent${directive.id}`, '/urgent', `/urgent  ${directive.id}`, `/urgent #${directive.id}`, `/URGENT ${directive.id}`,
    ` /urgent ${directive.id}`, `/urgent ${directive.id} on`, `/urgent ${directive.id} OFF`, `/urgent ${directive.id} off now`,
    '/urgently 3', `/Urgent ${directive.id}`,
  ]) {
    assert.equal(handleOwnerCommand(db, redactor, text), URGENT_SYNTAX_REPLY, text);
  }
  assert.equal(getDirective(db, directive.id)?.urgent, false);
  assert.equal(handleOwnerCommand(db, redactor, 'make #1 /urgent 1'), undefined);
});

test('/urgent 0 and /urgent 0 off are refused: #0 can never be urgent', () => {
  const { db, redactor } = setup();
  const reply = 'Directive #0 cannot be urgent: it covers the whole Ready queue. Mark the specific directive instead.';
  assert.equal(handleOwnerCommand(db, redactor, '/urgent 0'), reply);
  assert.equal(handleOwnerCommand(db, redactor, '/urgent 0 off'), reply);
  assert.equal(getDirective(db, 0)?.urgent, false);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
});
