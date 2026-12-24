import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSprint } from './weekly-pace.js';

// Kevin, 24 Dec 2026 (00:21 UTC, Telegram): sprint mode is turned off. The Dec 22–25 window is ended in code.
test('Kevin 24 Dec: the Dec 22–25 sprint is over, so its days run at normal pace', () => {
  assert.equal(isSprint(new Date('2026-12-23T17:00:00Z')), false, 'Dec 23 is not a sprint');
  assert.equal(isSprint(new Date('2026-12-24T00:30:00Z')), false, 'Dec 24, 00:30 UTC is not a sprint');
});

test('BULLPEN-81: the Dec 8–11 sprint still applies inside its dates', () => {
  assert.equal(isSprint(new Date('2026-12-09T17:00:00Z')), true);
  assert.equal(isSprint(new Date('2026-12-11T05:00:00Z')), false, 'the end is not included');
});
