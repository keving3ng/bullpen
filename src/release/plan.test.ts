import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { listedLiveCommit } from './plan.js';

test('BULLPEN-775: no success in a cut list of self-deploys leaves the live commit unread, not absent', () => {
  const row = (state: string): KegSelfDeployRow => ({ id: 'sd', state, ticket: null, commitSha: 'a'.repeat(40), createdAtMs: 0, releaseId: null, watchResult: null, classification: null, approved: false, files: null, lines: null });
  assert.equal(listedLiveCommit({ items: [row('failed')] }), undefined);
  assert.equal(listedLiveCommit({ items: [row('failed'), row('succeeded')], cutAt: 2 }), 'a'.repeat(40));
  assert.throws(() => listedLiveCommit({ items: [row('failed'), row('failed')], cutAt: 2 }), /live commit is unknown/);
});
