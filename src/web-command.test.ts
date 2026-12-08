import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import { WEB_SYNTAX_REPLY } from './web-command.js';

const PUBLIC_URL = 'https://bullpen.example.test';

function setup(): { send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  return { send: async (text) => handleOwnerCommand(db, redactor, text, undefined, undefined, { publicUrl: PUBLIC_URL }) };
}

test('BULLPEN-89: /web replies with the plain address, no login link', async () => {
  assert.equal(await setup().send('/web'), `Bullpen is at ${PUBLIC_URL}`);
});

test('/web works only as the exact owner command', async () => {
  const s = setup();
  assert.equal(await s.send('/web please'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('/WEB'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send(' /web'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('send me /web'), undefined);
  assert.equal(await s.send('/webinar'), undefined);
});
