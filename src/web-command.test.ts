import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import { WEB_SYNTAX_REPLY } from './web-command.js';
import { exchangeLoginToken } from './web/sessions.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const PUBLIC_URL = 'https://bullpen.example.test';
const LINK_PATTERN = /^Open https:\/\/bullpen\.example\.test\/login\?t=([0-9a-f]{64}) within 10 minutes\.$/;

function setup(): { db: ReturnType<typeof openDatabase>; send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const web = { publicUrl: PUBLIC_URL, now: () => NOW };
  return { db, send: async (text) => handleOwnerCommand(db, redactor, text, undefined, undefined, web) };
}

test('/web replies with a one-time login link that exchanges for a session', async () => {
  const s = setup();
  const reply = await s.send('/web');
  const token = LINK_PATTERN.exec(reply ?? '')?.[1];
  assert.notEqual(token, undefined);
  assert.notEqual(exchangeLoginToken(s.db, token ?? '', NOW), undefined);
});

test('/web issues a different token each time', async () => {
  const s = setup();
  assert.notEqual(await s.send('/web'), await s.send('/web'));
});

test('/web works only as the exact owner command', async () => {
  const s = setup();
  assert.equal(await s.send('/web please'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('/WEB'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send(' /web'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('send me /web'), undefined);
  assert.equal(await s.send('/webinar'), undefined);
  const count = s.db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get();
  assert.equal(count?.['n'], 0);
});
