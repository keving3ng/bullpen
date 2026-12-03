import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { exchangeLoginToken, issueLoginToken, readSessionCookie, sessionValid } from './sessions.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LATER = (ms: number): Date => new Date(NOW.getTime() + ms);

function cookie(sessionId: string): string {
  return `other=1; bullpen_session=${sessionId}`;
}

test('login token is single-use', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  const sessionId = exchangeLoginToken(db, token, NOW);
  assert.notEqual(sessionId, undefined);
  assert.equal(exchangeLoginToken(db, token, NOW), undefined);
});

test('expired token rejected', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  assert.equal(exchangeLoginToken(db, token, LATER(10 * MINUTE_MS)), undefined);
  const fresh = issueLoginToken(db, NOW);
  assert.notEqual(exchangeLoginToken(db, fresh, LATER(10 * MINUTE_MS - 1)), undefined);
});

test('forged cookie is not a session, and a login token is not a session id', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  assert.equal(sessionValid(db, cookie('f'.repeat(64)), NOW), false);
  assert.equal(sessionValid(db, cookie(token), NOW), false);
  assert.equal(sessionValid(db, undefined, NOW), false);
  assert.equal(sessionValid(db, 'bullpen_session=', NOW), false);
  assert.equal(sessionValid(db, 'nothing', NOW), false);
});

test('a session is valid for 12 hours and not after', () => {
  const db = openDatabase(':memory:');
  const sessionId = exchangeLoginToken(db, issueLoginToken(db, NOW), NOW) ?? '';
  assert.equal(sessionValid(db, cookie(sessionId), LATER(12 * HOUR_MS - 1)), true);
  assert.equal(sessionValid(db, cookie(sessionId), LATER(12 * HOUR_MS)), false);
});

test('only SHA-256 hashes are stored', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  const sessionId = exchangeLoginToken(db, token, NOW) ?? '';
  const stored = db.prepare('SELECT id_hash FROM web_sessions').all().map((row) => String(row['id_hash']));
  assert.equal(stored.length, 2);
  for (const secret of [token, sessionId]) {
    assert.equal(stored.includes(secret), false);
    assert.equal(stored.includes(createHash('sha256').update(secret).digest('hex')), true);
  }
});

test('session survives restart (same database reopened)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-web-'));
  try {
    const file = join(dir, 'bullpen.db');
    const first = openDatabase(file);
    const sessionId = exchangeLoginToken(first, issueLoginToken(first, NOW), NOW) ?? '';
    first.close();
    const second = openDatabase(file);
    assert.equal(sessionValid(second, cookie(sessionId), LATER(HOUR_MS)), true);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired rows are cleaned lazily', () => {
  const db = openDatabase(':memory:');
  issueLoginToken(db, NOW);
  issueLoginToken(db, LATER(20 * MINUTE_MS));
  const count = db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get();
  assert.equal(count?.['n'], 1);
});

test('readSessionCookie picks the named cookie only', () => {
  assert.equal(readSessionCookie('a=1; bullpen_session=abc; b=2'), 'abc');
  assert.equal(readSessionCookie('xbullpen_session=abc'), undefined);
});
