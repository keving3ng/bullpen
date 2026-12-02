import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';
import { checkSecretShape, GITHUB_CLASSIC_PREFIX, GITHUB_FINE_GRAINED_PREFIX, OAUTH_TOKEN_PREFIX } from './secret-shape.js';

test('a value with an expected prefix logs nothing', () => {
  const db = openDatabase(':memory:');
  assert.equal(checkSecretShape(db, new Redactor(), 'claude-oauth-token', `${OAUTH_TOKEN_PREFIX}01-abc`, [OAUTH_TOKEN_PREFIX]), true);
  assert.equal(listEvents(db, 0, 10).length, 0);
});

test('a wrong prefix logs a secret_shape error that names the secret but not the value', () => {
  const db = openDatabase(':memory:');
  const value = 'sk-ant-api03-wrongkindofkey';
  assert.equal(checkSecretShape(db, new Redactor(), 'claude-oauth-token', value, [OAUTH_TOKEN_PREFIX]), false);
  const events = listEvents(db, 0, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'error');
  assert.equal(events[0]?.payload['stage'], 'secret_shape');
  assert.equal(events[0]?.payload['secret'], 'claude-oauth-token');
  const logged = JSON.stringify(events);
  assert.ok(!logged.includes(value));
  assert.ok(!logged.includes('sk-ant-api'));
  assert.ok(!logged.includes('wrongkind'));
});

test('github-token accepts either github prefix and rejects others', () => {
  const db = openDatabase(':memory:');
  const prefixes = [GITHUB_FINE_GRAINED_PREFIX, GITHUB_CLASSIC_PREFIX];
  assert.equal(checkSecretShape(db, new Redactor(), 'github-token', 'github_pat_x', prefixes), true);
  assert.equal(checkSecretShape(db, new Redactor(), 'github-token', 'ghp_x', prefixes), true);
  assert.equal(checkSecretShape(db, new Redactor(), 'github-token', 'gho_x', prefixes), false);
  assert.equal(listEvents(db, 0, 10).length, 1);
});
