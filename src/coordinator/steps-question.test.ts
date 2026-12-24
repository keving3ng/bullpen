import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { KevinQuestion } from '../blockers/format.js';
import { applyDecisionToWorkbench } from './finalize.js';
import type { Decision } from './finalize.js';

const STEPS: Decision = {
  kind: 'blocked', reason: 'Needs Kevin', cause: 'user_input', userAction: '1. Tap Approve\n2. Reply done', fromCoordinator: true,
};

function fakes(questionError?: Error) {
  const patches: Array<Record<string, unknown>> = [];
  const filed: Array<{ id: string; claim: string; question: KevinQuestion }> = [];
  const wb = {
    getTicket: async () => ({ version: 2 }),
    updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => { patches.push(patch); return {}; },
  };
  const questions = {
    fileQuestion: async (id: string, claim: string, question: KevinQuestion) => {
      if (questionError !== undefined) throw questionError;
      filed.push({ id, claim, question });
    },
  };
  return { wb, questions, patches, filed };
}

const target = (wb: unknown, questions: unknown, claimToken: string | undefined) => ({
  wb: wb as WorkbenchClient, ticketId: 'VIVI-9', claimToken, redact: (text: string) => text, retryDelayMs: 0,
  ...(questions === undefined ? {} : { questions: questions as never }),
});

test('numbered steps are filed as a hands_on question under the claim, and the ticket is not blocked by the patch', async () => {
  const h = fakes();
  await applyDecisionToWorkbench(target(h.wb, h.questions, 'claim-1'), STEPS);
  assert.equal(h.filed.length, 1);
  assert.equal(h.filed[0]?.claim, 'claim-1');
  assert.equal(h.filed[0]?.question.kind, 'hands_on');
  assert.deepEqual(h.patches, [], 'Workbench holds the ticket on Kevin\'s question, so nothing else is written');
});

test('the filed question carries no secret, even one that straddles the size cut', async () => {
  const h = fakes();
  const secret = 'TOKEN-ABC123';
  // The secret starts at 1994, so the 2000-character cut keeps its first six characters: only redacting first keeps them out.
  const long = `${'x'.repeat(1994)}${secret}`;
  const wb = h.wb;
  const redacted = { ...target(wb, h.questions, 'claim-1'), redact: (text: string) => text.split(secret).join('[redacted]') };
  await applyDecisionToWorkbench(redacted, { ...STEPS, userAction: long, reason: secret });
  const sent = JSON.stringify(h.filed[0]?.question ?? {});
  assert.equal(sent.includes(secret), false);
  assert.equal(sent.includes('TOKEN-'), false, 'no part of the secret survives the cut');
});

test('when Workbench refuses the question, the steps stay on the ticket as the user-owned blocker, as before', async () => {
  const h = fakes(new Error('404 not found'));
  await applyDecisionToWorkbench(target(h.wb, h.questions, 'claim-1'), STEPS);
  assert.equal(h.filed.length, 0);
  assert.equal(h.patches.length, 1);
  assert.equal((h.patches[0]?.['blocker'] as { resolution: { owner: string } }).resolution.owner, 'user');
  assert.match(String((h.patches[0]?.['blocker'] as { reason: string }).reason), /Filing the steps as a question was refused: 404 not found/);
});

test('without a question client, or without a claim, the steps are the user-owned blocker as before (no filing)', async () => {
  const noClient = fakes();
  await applyDecisionToWorkbench(target(noClient.wb, undefined, 'claim-1'), STEPS);
  assert.equal(noClient.patches.length, 1);
  const noClaim = fakes();
  await applyDecisionToWorkbench(target(noClaim.wb, noClaim.questions, undefined), STEPS);
  assert.equal(noClaim.filed.length, 0);
  assert.equal(noClaim.patches.length, 1);
});
