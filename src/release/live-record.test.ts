import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchLiveRecorder } from '../clients/workbench.js';
import { recordLive } from './live-record.js';

const SHA = 'a'.repeat(40);
const CONFIRMED = { commits: [SHA], asked: { title: 't', description: '', acceptance: '', work_type: 'planned', labels: [] } };

test('BULLPEN-583: the record carries what is still confirmed when it is sent, and counts only those as closed', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const record = createWorkbenchLiveRecorder({
    baseUrl: 'https://wb.test', agent: 'bullpen-release',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ closed: ['BULLPEN-1', 'BULLPEN-9'] }), { status: 201 });
    },
  });
  const input = { projectId: 'bullpen', releaseId: 'rel-1', commit: SHA, shipped: [] };
  let still: Record<string, typeof CONFIRMED> = { 'BULLPEN-1': CONFIRMED, 'BULLPEN-2': CONFIRMED };
  const sending = recordLive(record, { ...input, confirmed: () => still });
  assert.deepEqual(await sending, { state: 'recorded', closed: ['BULLPEN-1'] });
  still = {};
  assert.deepEqual(await recordLive(record, { ...input, confirmed: () => still }), { state: 'recorded', closed: [] });
  assert.deepEqual(bodies.map((body) => Object.keys((body['confirmed'] ?? {}) as object)), [['BULLPEN-1', 'BULLPEN-2'], []]);
  assert.equal('confirmed' in (bodies[1] ?? {}), false);
});
