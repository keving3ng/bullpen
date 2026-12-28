import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from './db.js';
import { cleanWriteupText, listRecentWriteups, recordWriteup } from './writeups.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const PREFIXES = ['BULLPEN'];

function storedFor(text: string, link?: string): ReturnType<typeof listRecentWriteups>[number] | undefined {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('r1', 'bullpen', 'BULLPEN-1', 0, 'done', ?, ?, 'done')").run(NOW.toISOString(), NOW.toISOString());
  recordWriteup(db, { runId: 'r1', project: 'bullpen', ticket: 'BULLPEN-1', text, link, codePrefixes: PREFIXES, now: NOW });
  return listRecentWriteups(db, 10)[0];
}

test('BULLPEN-125: closing a ticket stores its write-up with the project and the time', () => {
  const stored = storedFor('The page now says in plain words what is running. It hides the technical details until you ask.', 'https://kgeng.dev/');
  assert.deepEqual(stored, {
    project: 'bullpen',
    text: 'The page now says in plain words what is running. It hides the technical details until you ask.',
    link: 'https://kgeng.dev/',
    at: NOW.toISOString(),
  });
});

test('BULLPEN-125: a write-up loses file names, paths, hashes and ticket codes, and is cut to four sentences', () => {
  const cases: Array<[string, string]> = [
    ['Fixed the crash in src/web/api.ts for BULLPEN-9. It is live.', 'Fixed the crash in a file for. It is live.'],
    ['Shipped at commit 3f9a1c2b7d. Kevin can see it.', 'Shipped. Kevin can see it.'],
    ['One. Two. Three. Four. Five.', 'One. Two. Three. Four.'],
  ];
  for (const [input, expected] of cases) assert.equal(cleanWriteupText(input, PREFIXES), expected, input);
});

test('BULLPEN-125 security: a write-up holding a token-like string is rejected, and an unsafe link is dropped', () => {
  const tokens = ['The key is sk-ant-oat01-abcdefghijklmnop done.', 'Used ghp_abcdefghijklmnopqrstuvwxyz0123456789 to push.', 'Secret aGVsbG8gd29ybGQgdGhpcyBpcyBsb25nIGJhc2U2NA== leaked.'];
  for (const text of tokens) assert.equal(cleanWriteupText(text, PREFIXES), undefined, text);
  assert.equal(storedFor('It works. People can see it.', 'javascript:alert(1)')?.link, undefined);
});
