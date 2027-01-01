import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import { applyDecisionToWorkbench } from './coordinator/finalize.js';
import { securityCloseRefusal } from './leon/ticket-close.js';
import { SECOND_AGENT_ACTION } from './second-agent.js';

test('BULLPEN-844: a ticket whose labels cannot be read is parked for a second agent, never written done, and Leon cannot close it', async () => {
  const cases: Array<[string, Partial<WorkbenchTicket>]> = [
    ['unreadable labels', { labels: [], labelsUnreadable: true }],
    ['no labels at all', {}],
  ];
  for (const [name, fields] of cases) {
    const patches: Array<Record<string, unknown>> = [];
    const ticket = { id: 'T-1', version: 1, status: 'in_progress', ...fields } as WorkbenchTicket;
    const wb = { getTicket: async () => ticket, updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => { patches.push(patch); return ticket; } } as unknown as WorkbenchClient;
    const result = { status: 'done' as const, summary: 'Done', evidence: { commit: 'abc1234' } };
    await applyDecisionToWorkbench({ wb, ticketId: 'T-1', claimToken: 'claim', redact: (text) => text, retryDelayMs: 0 }, { kind: 'done', result });
    assert.deepEqual(patches.map((patch) => [patch['status'], (patch['blocker'] as { resolution: unknown }).resolution]), [['blocked', { owner: 'agent', action: SECOND_AGENT_ACTION }]], name);
    assert.notEqual(securityCloseRefusal(ticket), undefined, name);
  }
});
