import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import { applyDecisionToWorkbench, finishedProof, outcomeEventFor } from './finalize.js';
import type { Decision } from './finalize.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readResultFile } from './result.js';

const COMMIT = 'a'.repeat(40);
const PROOF = `## Proof\nchange: ${COMMIT.slice(0, 7)} on main, pushed to origin/main\ntests: \`npm test\` exit 0\nnot verified: n/a: nothing outstanding`;

async function blockerFor(releaseProof: string | undefined, refuse = false): Promise<Record<string, unknown>> {
  const patches: Array<Record<string, unknown>> = [];
  const wb = {
    getTicket: async () => ({ version: 2, projectId: 'bench' }),
    updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => {
      const blocker = patch['blocker'] as { resolution: Record<string, unknown> };
      if (refuse && 'condition' in blocker.resolution) throw new WorkbenchError('unknown condition', 400);
      patches.push(patch);
      return {};
    },
  };
  const decision: Decision = {
    kind: 'blocked', cause: 'verification', releaseCommit: COMMIT, reason: 'Needs a Manta release.',
    ...(releaseProof === undefined ? {} : { releaseProof }),
  };
  await applyDecisionToWorkbench(
    { wb: wb as unknown as WorkbenchClient, ticketId: 'BENCH-1', claimToken: 'claim-1', redact: (text) => text, retryDelayMs: 0 },
    decision,
  );
  assert.equal(patches.length, 1);
  assert.equal(patches[0]?.['status'], 'blocked', 'a finished ticket waits; it is never sent to Ready');
  return patches[0]?.['blocker'] as Record<string, unknown>;
}

test('BULLPEN-427: a finished run waiting on a release carries the live condition that closes it', async () => {
  const blocker = await blockerFor(PROOF);
  const resolution = blocker['resolution'] as Record<string, unknown>;
  assert.equal(resolution['owner'], 'agent', 'Workbench closes only agent-owned waits');
  assert.match(String(resolution['action']), /record_live_release, covering every commit/, 'BULLPEN-590: the release action says to record it');
  assert.match(String(resolution['action']), /ask Kevin first if it changes logins, secrets, access or approval rules, or deletes data$/, 'BULLPEN-563: the action alone still says when to ask');
  assert.deepEqual(resolution['condition'], { kind: 'finished_live', project: 'bench', commit: COMMIT, proof: PROOF, open_check: false });
});

test('BULLPEN-427: without proof the release wait stays the operator\'s, with no condition', async () => {
  const resolution = (await blockerFor(undefined))['resolution'] as Record<string, unknown>;
  assert.equal(resolution['owner'], 'external_party');
  assert.equal('condition' in resolution, false);
});

test('BULLPEN-427: proof is the summary\'s own Proof section, and only that', () => {
  assert.equal(finishedProof(`Did the thing.\n\n${PROOF}`), PROOF);
  assert.equal(finishedProof('Did the thing.'), undefined);
  assert.equal(finishedProof('See ## Proof later.'), undefined);
  assert.equal(finishedProof(`## Proof\n${'x'.repeat(4000)}`), undefined, 'a proof too long for Workbench is not cut');
});

test('BULLPEN-427: a proof that leaves something unverified keeps a check open, so it goes to review', async () => {
  const open = PROOF.replace('not verified: n/a: nothing outstanding', 'not verified: the phone layout');
  const resolution = (await blockerFor(open))['resolution'] as { condition: { open_check: boolean } };
  assert.equal(resolution.condition.open_check, true);
});

test('BULLPEN-427: when Workbench refuses the condition, the ticket still gets the operator wait', async () => {
  const resolution = (await blockerFor(PROOF, true))['resolution'] as Record<string, unknown>;
  assert.equal(resolution['owner'], 'external_party');
});

test('BULLPEN-427: a second "not verified" line that names a gap keeps the check open', async () => {
  const two = `${PROOF}\n- not verified: the phone layout`;
  const resolution = (await blockerFor(two))['resolution'] as { condition: { open_check: boolean } };
  assert.equal(resolution.condition.open_check, true);
});

test('BULLPEN-427: "n/a" followed by a gap keeps the check open', async () => {
  const hedged = PROOF.replace('n/a: nothing outstanding', 'n/a: except the phone layout');
  const resolution = (await blockerFor(hedged))['resolution'] as { condition: { open_check: boolean } };
  assert.equal(resolution.condition.open_check, true);
});

test('BULLPEN-427: steps or a proposal that cannot be read are marked, not treated as absent', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'release-wait-')), 'result.json');
  const read = (extra: object): boolean | undefined => {
    writeFileSync(file, JSON.stringify({ status: 'blocked', summary: 's', evidence: {}, ...extra }));
    return readResultFile(file).result?.partly_unread;
  };
  assert.equal(read({}), undefined);
  assert.equal(read({ proposal: { wrong: true } }), true);
  assert.equal(read({ user_action: ['step'] }), true);
});

test('BULLPEN-427: a continuation line or a reworded gap keeps the check open', async () => {
  for (const proof of [`${PROOF}\nthe phone layout was not looked at`, `${PROOF}\n- Not-verified: phone layout`]) {
    const resolution = (await blockerFor(proof))['resolution'] as { condition: { open_check: boolean } };
    assert.equal(resolution.condition.open_check, true, proof);
  }
});

test("BULLPEN-427: when Workbench refuses the wait on Bullpen's own commit, the ticket keeps the release job's plain wait", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const wb = {
    getTicket: async () => ({ version: 2, projectId: 'bullpen' }),
    updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => {
      sent.push(patch);
      if (sent.length === 1) throw new WorkbenchError('unknown condition', 400);
      return {};
    },
  };
  await applyDecisionToWorkbench(
    { wb: wb as unknown as WorkbenchClient, ticketId: 'BULLPEN-1', claimToken: 'claim-1', redact: (text) => text, retryDelayMs: 0 },
    { kind: 'blocked', cause: 'dependency', reason: 'merged', releaseWait: COMMIT },
  );
  assert.deepEqual(sent.at(-1), { status: 'blocked', blocker: { cause: 'release', reason: 'merged', resolution: { owner: 'agent', action: 'ships with next self-deploy' } } });
  assert.equal(sent.length, 2);
});

test('BULLPEN-705: a block that waits for the release job says so in its event', () => {
  const blocked: Decision = { kind: 'blocked', cause: 'dependency', reason: 'merged' };
  assert.equal(outcomeEventFor({ ...blocked, releaseWait: COMMIT })?.payload['shipsOnRelease'], true);
  assert.equal(outcomeEventFor(blocked)?.payload['shipsOnRelease'], undefined);
  const cases: [string, Decision, string, true | undefined][] = [
    ['an unverified claim', blocked, 'dependency', undefined],
    ['a merge Bullpen saw on main', { ...blocked, releaseWait: COMMIT }, 'release', true],
    ['a push Bullpen made', { ...blocked, pushConfirmed: true }, 'release', true],
  ];
  for (const [name, decision, cause, ships] of cases) {
    const payload = outcomeEventFor(decision)?.payload;
    assert.deepEqual([payload?.['cause'], payload?.['shipsOnRelease']], [cause, ships], `BENCH-441: ${name}`);
  }
});
