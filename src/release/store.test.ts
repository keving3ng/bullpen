import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openDatabase } from '../store/db.js';
import { endRelease, insertRelease, retryAfter } from './store.js';

test('release retry: a Manta-side deferral holds every head back, so a new push during the backoff does not go back to Manta', () => {
  const db = openDatabase(':memory:');
  insertRelease(db, { id: 'busy', startedAt: '2026-12-22T22:00:00.000Z', head: 'HEAD-A', tickets: [], anchor: '', closable: [], untrusted: [] });
  endRelease(db, 'busy', { state: 'deferred', reason: 'Keg busy', at: '2026-12-22T22:00:00.000Z', retryAfter: '2026-12-22T23:30:00.000Z' });
  assert.equal(retryAfter(db, '2026-12-22T23:00:00.000Z'), '2026-12-22T23:30:00.000Z', 'a new head waits for the Manta retry time');
  assert.equal(retryAfter(db, '2026-12-22T23:45:00.000Z'), undefined, 'after the retry time the new head may go');
});
