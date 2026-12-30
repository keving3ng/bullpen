import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient } from './clients/workbench.js';
import type { WorkbenchTicket } from './clients/workbench.js';
import { hasHumanHold } from './trusted-start.js';

const LABELS = ['needs-kevin', 'needs-kevin-input', 'question-pending', 'human-signoff', 'Security_Core', 'security-review'];

async function ticketWith(fields: Record<string, unknown>): Promise<WorkbenchTicket> {
  const payload = { id: 'BULLPEN-1', project_id: 'bullpen', title: 't', status: 'ready', version: 1, created_by: 'human', ...fields };
  const fetch = (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof globalThis.fetch;
  return createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch }).getTicket('BULLPEN-1');
}

test('BULLPEN-802: a ticket Workbench says nothing holds is not held', async () => {
  assert.equal(hasHumanHold(await ticketWith({ labels: ['infra'], held_for_human: [] })), false);
});

for (const label of LABELS) {
  test(`BULLPEN-802: ${label} keeps a ticket for Kevin when Workbench omits held_for_human`, async () => {
    const ticket = await ticketWith({ labels: [label] });
    assert.equal(ticket.heldForHuman, undefined);
    assert.equal(hasHumanHold(ticket), true, `${label} is not treated as a human hold`);
  });
}
