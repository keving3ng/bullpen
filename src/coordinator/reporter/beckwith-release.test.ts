import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../../store/db.js';
import { Redactor } from '../../store/redact.js';
import { createContainerHost } from './intake-listener.js';

const TOKENS = { jonas: 'jonas-launcher-token', beckwith: 'beckwith-launcher-token' };
const COMMIT = 'c'.repeat(40);

test('BULLPEN-659: claim answers name the running commit to beckwith only, and omit it when unknown', async (t) => {
  for (const [released, expected] of [[COMMIT, { contractVersion: 1, releasedCommit: COMMIT, run: null }], [undefined, { contractVersion: 1, run: null }]] as const) {
    const created = createContainerHost({
      db: openDatabase(':memory:'), redactor: new Redactor(), port: 0, wanted: true, bind: '127.0.0.1', sources: ['127.0.0.1'],
      readLauncherToken: async () => TOKENS.jonas,
      readBeckwithToken: async () => TOKENS.beckwith,
      releasedCommit: async () => released,
    });
    await created.start();
    t.after(() => created.stop());
    const address = created.address();
    assert.ok(address !== null && typeof address === 'object');
    const claim = async (launcherId: keyof typeof TOKENS): Promise<unknown> => {
      const response = await fetch(`http://127.0.0.1:${address.port}/agent/claim`, { method: 'POST', headers: { authorization: `Bearer ${TOKENS[launcherId]}` }, body: JSON.stringify({ contractVersion: 1, launcherId, activeRunIds: [] }) });
      return response.json();
    };
    assert.deepEqual(await claim('beckwith'), expected);
    assert.deepEqual(await claim('jonas'), { contractVersion: 1, run: null });
  }
});
