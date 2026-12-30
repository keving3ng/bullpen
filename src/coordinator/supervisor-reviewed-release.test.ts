import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DONE_RESULT, MAIN_BEFORE, PR_DONE_RESULT, dispatchAndWait, mainListing, makeHarness, patches, prHarness, pullView } from './supervisor-harness.test.js';

const MERGED = 'a'.repeat(40);
const PUSHED = { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: MERGED } };

function releaseWait(patch: Record<string, unknown> | undefined): unknown {
  const blocker = patch?.['blocker'] as { resolution: { condition?: { commit: string } } } | undefined;
  return { status: patch?.['status'], commit: blocker?.resolution.condition?.commit };
}

test('a run on a reviewed-release service gets no deploy credential, even with a stored token, and waits for the release instead of closing', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: PUSHED, overpourReviewedRelease: 'proven', gitResult: mainListing([MERGED]) });
  await dispatchAndWait(h);
  assert.equal(h.spawns[0]?.kegTokenValue, '');
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /Do not deploy/);
  assert.doesNotMatch(prompt, /npm run homelab:deploy/);
  assert.deepEqual(releaseWait(patches(h).at(-1)), { status: 'blocked', commit: MERGED });
});

test('a merged pull request on a reviewed-release service schedules no deploy run and waits for the release', async () => {
  const h = prHarness({
    overpourReviewedRelease: 'proven', gitResult: mainListing([MAIN_BEFORE]), results: [PR_DONE_RESULT],
    pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: MERGED })],
  });
  await dispatchAndWait(h);
  await h.sup.recheckPullRequests();
  assert.equal(h.spawns[0]?.kegTokenValue, '');
  assert.deepEqual(releaseWait(patches(h).at(-1)), { status: 'blocked', commit: MERGED });
  assert.equal(h.events().some((event) => event.payload['deployRetryCommit'] !== undefined), false);
});

test('until Bullpen has proven it can release a service, its runs keep the deploy credential and release it themselves', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: PUSHED, overpourReviewedRelease: 'unproven' });
  await dispatchAndWait(h);
  assert.notEqual(h.spawns[0]?.kegTokenValue, '');
  assert.doesNotMatch(h.spawns[0]?.args[1] ?? '', /Do not deploy/);
});

test('BULLPEN-720: a commit the run names but never pushed to main does not leave the ticket waiting for a release', async () => {
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: PUSHED, overpourReviewedRelease: 'proven',
    gitResult: (args) => (args.includes('merge-base') || args.includes('diff') || args.includes('rev-parse') ? { code: 128, stdout: '' } : undefined),
  });
  await dispatchAndWait(h);
  const blocker = patches(h).at(-1)?.['blocker'] as { cause: string; reason: string } | undefined;
  assert.equal(blocker?.cause, 'verification');
  assert.match(blocker?.reason ?? '', /could not be found on main/);
});

test('BULLPEN-720: a commit Bullpen had already released when the run ended goes to Leon instead of waiting for a release', async () => {
  const recorded = { stage: 'reviewed_release', state: 'recorded', head: 'c'.repeat(40), covers: [MERGED] };
  const provenLater = { stage: 'reviewed_release', proven: true, settled: 'c'.repeat(40) };
  const cases = (): Record<string, ReturnType<typeof makeHarness>> => ({
    pushed: makeHarness({ fixture: 'stream-ok.jsonl', result: PUSHED, overpourReviewedRelease: 'proven', gitResult: mainListing([MERGED]) }),
    'merged pull request': prHarness({
      overpourReviewedRelease: 'proven', gitResult: mainListing([MAIN_BEFORE]), results: [PR_DONE_RESULT],
      pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: MERGED })],
    }),
  });
  const seeded = [recorded, provenLater].flatMap((payload) => Object.entries(cases()).map(([name, h]) => ({ name: `${name}, ${'state' in payload ? 'recorded' : 'older than the first proof'}`, h, payload })));
  for (const { name, h, payload } of seeded) {
    h.db.prepare("INSERT INTO events (ts, actor, kind, project, payload) VALUES ('2026-12-28', 'release', 'deploy', 'overpour', ?)").run(JSON.stringify(payload));
    await dispatchAndWait(h);
    await h.sup.recheckPullRequests();
    const blocker = patches(h).at(-1)?.['blocker'] as { cause: string; reason: string } | undefined;
    assert.equal(blocker?.cause, 'verification', name);
    assert.match(blocker?.reason ?? '', /already live/, name);
  }
});
