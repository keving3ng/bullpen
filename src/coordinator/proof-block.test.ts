import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient } from '../clients/workbench.js';
import { applyDecisionToWorkbench, ticketHolds } from './finalize.js';
import type { Decision } from './finalize.js';

const EVIDENCE = { commit: 'abc1234', release_id: 'rel-1', health: 'ok' };
const LINES = ['change', 'slop', 'tests', 'red/green', 'ui', 'live', 'not verified'];

async function written(summary: string): Promise<{ result: string; decision: Decision }> {
  const patches: Record<string, unknown>[] = [];
  const wb = {
    getTicket: async () => ({ id: 'T-1', version: 1 }),
    updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => {
      patches.push(patch);
      return { id: 'T-1', version: 2 };
    },
  } as unknown as WorkbenchClient;
  const decision: Decision = { kind: 'done', result: { status: 'done', summary, evidence: EVIDENCE } };
  await applyDecisionToWorkbench({ wb, ticketId: 'T-1', claimToken: 'claim', redact: (text) => text, retryDelayMs: 0 }, decision);
  return { result: String(patches[0]?.['result']), decision };
}

function values(result: string, name: string): string[] {
  return result.split('\n').filter((line) => line.startsWith(`${name}:`)).map((line) => line.slice(name.length + 1).trim());
}

test('BULLPEN-650: a done result always carries a full Proof block', async () => {
  const cases: [string, string, Record<string, string>][] = [
    ['no block', 'Shipped it.', { change: 'commit abc1234', tests: 'n/a: not reported by the run', live: 'release rel-1, health ok' }],
    ['a partial block keeps what the run wrote', 'Shipped.\n## Proof  \ntests: `npm test` exit 0\nui: n/a', { tests: '`npm test` exit 0', ui: 'n/a: not reported by the run' }],
  ];
  for (const [name, summary, expected] of cases) {
    const { result, decision } = await written(summary);
    assert.equal(result.split('\n').filter((line) => line === '## Proof').length, 1, name);
    for (const line of LINES) assert.equal(values(result, line).length, 1, `${name}: ${line}`);
    for (const [line, value] of Object.entries(expected)) assert.deepEqual(values(result, line), [value], `${name}: ${line}`);
    const state = { ticket: { status: 'done' }, result } as Parameters<typeof ticketHolds>[0];
    assert.equal(ticketHolds(state, decision, (text) => text), true, name);
    const old = { ticket: { status: 'done' }, result: `${summary}\n\nEvidence: ${JSON.stringify(EVIDENCE)}` } as Parameters<typeof ticketHolds>[0];
    assert.equal(ticketHolds(old, decision, (text) => text), true, `${name}: written before the Proof block`);
  }
});
