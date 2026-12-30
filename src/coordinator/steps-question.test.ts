import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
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
  const reason = `${'x'.repeat(948)}${secret}${'y'.repeat(200)}`;
  const redacted = { ...target(h.wb, h.questions, 'claim-1'), redact: (text: string) => text.split(secret).join('[redacted]') };
  await applyDecisionToWorkbench(redacted, { ...STEPS, userAction: `1. Paste ${secret}`, reason });
  const sent = JSON.stringify(h.filed[0]?.question ?? {});
  assert.equal(h.filed.length, 1);
  assert.equal(sent.includes('TOKEN-'), false, 'no part of the secret survives the cut');
});

test('BULLPEN-455: the steps question keeps every step, says why the run stopped and marks a cut reason', async () => {
  const cases: Array<[string, string, RegExp]> = [
    ['short', 'Needs a DNS record', /^1\. Tap Approve\n2\. Reply done\n\nWhy it stopped: Needs a DNS record$/],
    ['long', 'r'.repeat(3000), /^1\. Tap Approve\n2\. Reply done\n\nWhy it stopped: r+… \(cut\)$/],
  ];
  for (const [name, reason, expected] of cases) {
    const h = fakes();
    await applyDecisionToWorkbench(target(h.wb, h.questions, 'claim-1'), { ...STEPS, reason });
    const why = h.filed[0]?.question.why ?? '';
    assert.match(why, expected, name);
    assert.ok(why.length <= 1000, name);
  }
});

test('BULLPEN-455: steps too long for a Workbench question stay whole on the ticket instead of being cut', async () => {
  const long = `1. ${'s'.repeat(1500)}`;
  for (const userAction of [long, `1. ${'s'.repeat(950)}`]) {
    const h = fakes();
    await applyDecisionToWorkbench(target(h.wb, h.questions, 'claim-1'), { ...STEPS, userAction, reason: 'r'.repeat(200) });
    assert.equal(h.filed.length, 0);
    const blocker = h.patches[0]?.['blocker'] as { reason: string };
    assert.equal(blocker.reason, `${'r'.repeat(200)}\n\nSteps for Kevin:\n${userAction}`);
  }
});

test('BENCH-309: a refused steps question is Kevin\'s hold, not a wait that expires', async () => {
  const h = fakes(new Error('409 refused'));
  const held: Array<[string, string]> = [];
  const wb = { ...h.wb, kevinHold: { place: async (id: string, reason: string) => { held.push([id, reason]); return true; }, lift: async (_id: string, version: number) => version } };
  await applyDecisionToWorkbench(target(wb, h.questions, 'claim-1'), STEPS);
  assert.deepEqual(held.map(([id]) => id), ['VIVI-9']);
  assert.match(held[0]?.[1] ?? '', /Steps for Kevin:\n1\. Tap Approve/);
  assert.deepEqual(h.patches, []);
});

test('BENCH-309: when Workbench refuses the question, the steps stay on the ticket under a hold', async () => {
  const h = fakes(new Error('404 not found'));
  await applyDecisionToWorkbench(target(h.wb, h.questions, 'claim-1'), STEPS);
  assert.equal(h.filed.length, 0);
  assert.equal(h.patches.length, 1);
  assert.equal((h.patches[0]?.['blocker'] as { resolution: { owner: string } }).resolution.owner, 'user');
  assert.match(String((h.patches[0]?.['blocker'] as { reason: string }).reason), /Filing the steps as a question was refused: 404 not found/);
});

test('without a question client, or without a claim, the steps stay on the ticket (no filing)', async () => {
  const noClient = fakes();
  await applyDecisionToWorkbench(target(noClient.wb, undefined, 'claim-1'), STEPS);
  assert.equal(noClient.patches.length, 1);
  const noClaim = fakes();
  await applyDecisionToWorkbench(target(noClaim.wb, noClaim.questions, undefined), STEPS);
  assert.equal(noClaim.filed.length, 0);
  assert.equal(noClaim.patches.length, 1);
});

for (const [name, found, kept] of [
  ['still waiting with no claim', { status: 'waiting_for_results' }, true],
  ['back in Ready', { status: 'ready' }, true],
  ['claimed by another run', { status: 'ready', claimActive: true }, false],
  ['finished', { status: 'done' }, false],
  ['blocked by someone else', { status: 'blocked' }, false],
] as const) {
  test(`BENCH-309: a stop whose claim is gone ${kept ? 'is still written on' : 'leaves alone'} a ticket ${name}`, async () => {
    const h = fakes();
    const wb = {
      getTicket: async () => ({ version: 2, ...found }),
      updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>, claim?: string) => {
        if (claim !== undefined) throw new WorkbenchError('not claimed', 409);
        if ((patch['blocker'] as { resolution: { owner: string } }).resolution.owner === 'user') throw new WorkbenchError('refused', 403);
        h.patches.push(patch);
        return {};
      },
      release: async () => { throw new WorkbenchError('not claimed', 409); },
    };
    const stop = applyDecisionToWorkbench(target(wb, undefined, 'claim-1'), { kind: 'stopped', reason: 'no', byKevin: true });
    if (kept) await stop;
    else await assert.rejects(stop, /not claimed/);
    assert.deepEqual(h.patches.map((patch) => (patch['blocker'] as { resolution: { owner: string } }).resolution.owner), kept ? ['agent'] : []);
    assert.ok(h.patches.every((patch) => !('off_kevin_list' in patch)), 'BULLPEN-711: his own stop still waits on him');
  });
}

test('BULLPEN-711: an agent\'s stop that ends a results wait says why; one on a Ready ticket ends no wait', async () => {
  for (const [status, expected] of [['waiting_for_results', { withdrawn: 'Run stopped: replaced' }], ['ready', undefined]] as const) {
    const h = fakes();
    const wb = {
      getTicket: async () => ({ version: 2, status }),
      updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>, claim?: string) => {
        if (claim !== undefined) throw new WorkbenchError('not claimed', 409);
        h.patches.push(patch);
        return {};
      },
      release: async () => { throw new WorkbenchError('not claimed', 409); },
    };
    await applyDecisionToWorkbench(target(wb, undefined, 'claim-1'), { kind: 'stopped', reason: 'replaced', byKevin: false });
    assert.deepEqual(h.patches.map((patch) => patch['off_kevin_list']), [expected], status);
  }
});
