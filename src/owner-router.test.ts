import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDirective, proposeStandingDirective, seedDirectiveZero } from './directives.js';
import type { TurnOrigin } from './leon/turn-context.js';
import { createOwnerMessageRouter } from './owner-router.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';

interface Setup {
  db: ReturnType<typeof openDatabase>;
  redactor: Redactor;
  calls: [string, TurnOrigin][];
  route: ReturnType<typeof createOwnerMessageRouter>;
}

function setup(): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const calls: [string, TurnOrigin][] = [];
  const leon = {
    handle: async (text: string, origin: TurnOrigin): Promise<string> => {
      calls.push([text, origin]);
      return 'leon reply';
    },
  };
  return { db, redactor, calls, route: createOwnerMessageRouter({ db, redactor, leon }) };
}

test('/approve is answered by Bullpen and never reaches Leon', async () => {
  const { db, redactor, calls, route } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'Keep deps patched');
  assert.equal(await route({ text: `/approve ${proposed.id}`, messageId: 5 }), `Standing rule #${proposed.id} is active: "Keep deps patched"`);
  assert.equal(getDirective(db, proposed.id)?.active, true);
  assert.deepEqual(calls, []);
});

test('any other message is a Leon turn with a kevin_telegram origin carrying the exact message id', async () => {
  const { calls, route } = setup();
  assert.equal(await route({ text: 'hello', messageId: 4242 }), 'leon reply');
  assert.deepEqual(calls, [['hello', { kind: 'kevin_telegram', messageId: 4242, text: 'hello' }]]);
});

test('a near-miss command gets the syntax reply and never reaches Leon', async () => {
  const { calls, route } = setup();
  assert.match(await route({ text: '/approve #3', messageId: 6 }), /^Use exactly \/approve <id>/);
  assert.deepEqual(calls, []);
});
