import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient } from '../clients/workbench.js';
import { applyDecisionToWorkbench, ticketHolds } from './finalize.js';
import type { Decision } from './finalize.js';

const EVIDENCE = { commit: 'abc1234', release_id: 'rel-1', health: 'ok' };
const INCOMPLETE = 'not verified, the run wrote only part of the Proof';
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
  const cases: [string, string, Record<string, string | string[]>][] = [
    ['no block', 'Shipped it.', { change: 'commit abc1234', tests: 'n/a: not reported by the run', live: 'release rel-1, health ok' }],
    ['a partial block keeps what the run wrote and cannot verify', 'Shipped.\n## Proof  \ntests: `npm test` exit 0\nui: n/a', { tests: ['`npm test` exit 0', INCOMPLETE], ui: 'n/a: not reported by the run' }],
    ['a partial block without tests cannot verify either', 'Shipped.\n## Proof\nchange: abc1234 on main, pushed to origin/main', { change: 'abc1234 on main, pushed to origin/main', tests: ['n/a: not reported by the run', INCOMPLETE] }],
    ['a full block is left as written', `Shipped.\n## Proof\n${LINES.map((line) => `${line}: seen`).join('\n')}`, { tests: 'seen' }],
  ];
  for (const [name, summary, expected] of cases) {
    const { result, decision } = await written(summary);
    assert.equal(result.split('\n').filter((line) => line === '## Proof').length, 1, name);
    for (const line of LINES) assert.ok(values(result, line).length > 0, `${name}: ${line}`);
    for (const [line, value] of Object.entries(expected)) assert.deepEqual(values(result, line), [value].flat(), `${name}: ${line}`);
    const state = { ticket: { status: 'done' }, result } as Parameters<typeof ticketHolds>[0];
    assert.equal(ticketHolds(state, decision, (text) => text), true, name);
    const old = { ticket: { status: 'done' }, result: `${summary}\n\nEvidence: ${JSON.stringify(EVIDENCE)}` } as Parameters<typeof ticketHolds>[0];
    assert.equal(ticketHolds(old, decision, (text) => text), true, `${name}: written before the Proof block`);
  }
});
