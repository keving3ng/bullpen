import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KegError } from '../clients/keg.js';
import { getSelfDeploy, lastSucceededCommit, runningCommit, recordedLiveCommit, listRecentSelfDeploys, refusalReason, submitSelfDeploy } from './submit.js';
import type { SelfDeployAccepted } from './submit.js';

const TOKEN = 'minted-keg-token-value';
const SHA = 'a'.repeat(40);
const DEPLOY_ID = 'b'.repeat(32);
const CONNECTION = { kegUrl: 'http://keg.test/', agent: 'bullpen-coord-bullpen-BULLPEN-31', token: TOKEN };
const SUBMISSION = {
  commitSha: SHA,
  workbenchTaskId: 'BULLPEN-31',
  title: 'Fix the brief',
  review: { reviewer_verdict: 'minor_only' as const, reviewer_summary: 'minor: rename x' },
};

interface Call { url: string; method: string; headers: Record<string, string>; body: string | undefined }

function fakeFetch(status: number, payload: unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) }, body });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
  return { fetch: fn, calls };
}

test('submit sends commit, ticket and verdict, exactly the contract body, and never logs the token', async () => {
  const fake = fakeFetch(202, { self_deploy_id: DEPLOY_ID, state: 'queued' });
  const logged: unknown[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const capture = (...args: unknown[]): void => { logged.push(...args); };
  Object.assign(console, { log: capture, error: capture, warn: capture, info: capture });
  let accepted: SelfDeployAccepted | undefined;
  try {
    accepted = await submitSelfDeploy(CONNECTION, SUBMISSION, fake.fetch);
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(accepted, { self_deploy_id: DEPLOY_ID, state: 'queued' });
  const call = fake.calls[0];
  assert.equal(call?.url, 'http://keg.test/api/services/bullpen/self-deploys');
  assert.equal(call?.method, 'POST');
  assert.equal(call?.headers['Authorization'], `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(call?.body ?? ''), {
    commit_sha: SHA,
    workbench_task_id: 'BULLPEN-31',
    idempotency_key: `BULLPEN-31-${SHA}`,
    title: 'Fix the brief',
    reviewer_verdict: 'minor_only',
    reviewer_summary: 'minor: rename x',
  });
  assert.ok(!(call?.body ?? '').includes(TOKEN), 'token in the body');
  assert.equal(logged.length, 0, 'submit logged something');
});

test('submit refuses a non-40-hex commit before calling Keg', async () => {
  const fake = fakeFetch(202, { self_deploy_id: DEPLOY_ID, state: 'queued' });
  await assert.rejects(submitSelfDeploy(CONNECTION, { ...SUBMISSION, commitSha: 'HEAD' }, fake.fetch));
  assert.equal(fake.calls.length, 0);
});

test('409 refusals surface Keg\'s code verbatim', async () => {
  for (const code of ['self_deploy_frozen', 'self_deploy_in_flight', 'self_deploy_rate_limited', 'stale_base']) {
    const fake = fakeFetch(409, { error: 'refused', code });
    const error = await submitSelfDeploy(CONNECTION, SUBMISSION, fake.fetch).catch((rejection: unknown) => rejection);
    assert.ok(error instanceof KegError && error.status === 409);
    assert.equal(refusalReason(error), code);
  }
  const forbidden = await submitSelfDeploy(CONNECTION, SUBMISSION, fakeFetch(403, { error: 'no', code: 'provenance_mismatch' }).fetch).catch((e: unknown) => e);
  assert.equal(refusalReason(forbidden), 'provenance_mismatch');
});

test('a malformed 202 rejects', async () => {
  const fake = fakeFetch(202, { self_deploy_id: 'short', state: 'queued' });
  await assert.rejects(submitSelfDeploy(CONNECTION, SUBMISSION, fake.fetch), (error: unknown) => error instanceof KegError && error.status === 502);
});

test('the recent list reads {items} and finds the newest succeeded commit', async () => {
  const older = 'c'.repeat(40);
  const items = [{ state: 'failed', commit_sha: SHA }, { state: 'succeeded', commit_sha: older }, { state: 'succeeded', commit_sha: 'bad' }];
  const fake = fakeFetch(200, { items });
  const recent = await listRecentSelfDeploys(CONNECTION, fake.fetch);
  assert.equal(fake.calls[0]?.url, 'http://keg.test/api/services/bullpen/self-deploys?limit=20');
  assert.equal(lastSucceededCommit(recent), older);
  assert.equal(lastSucceededCommit([]), undefined);
});

test('the running commit comes from the self-deploy list when releases are refused or carry no commit', async () => {
  const items = [{ state: 'succeeded', commit_sha: SHA }];
  for (const releases of [{ status: 403, body: { error: 'Credential does not permit this operation' } }, { status: 200, body: { items: [{ commit: null }] } }]) {
    const fetchFn: typeof fetch = async (input) =>
      String(input).endsWith('/releases')
        ? new Response(JSON.stringify(releases.body), { status: releases.status })
        : new Response(JSON.stringify({ items }), { status: 200 });
    assert.equal(await runningCommit(CONNECTION, fetchFn), SHA);
  }
});

test('BULLPEN-769: a newest release with no commit borrows one only from a release of the same image, so a rollback borrows none', async () => {
  const other = 'c'.repeat(40);
  const cases: Array<[string, unknown[], string | null | undefined]> = [
    ['plain redeploy', [{ image: 'i1', commit: null }, { image: 'i2', commit: other }, { image: 'i1', commit: SHA }], SHA],
    ['rollback or other code', [{ image: 'i1', commit: null }, { image: 'i2', commit: SHA }], null],
    ['no image to compare', [{ commit: null }, { commit: SHA }], null],
    ['newest records one', [{ image: 'i1', commit: SHA }, { image: 'i1', commit: other }], SHA],
    ['no releases', [], undefined],
  ];
  for (const [name, items, expected] of cases) assert.equal(await recordedLiveCommit(CONNECTION, fakeFetch(200, { items }).fetch), expected, name);
});

test('a bare-array or unwrapped list is refused', async () => {
  for (const payload of [[{ state: 'succeeded', commit_sha: SHA }], { self_deploys: [] }]) {
    await assert.rejects(listRecentSelfDeploys(CONNECTION, fakeFetch(200, payload).fetch), (error: unknown) => error instanceof KegError && error.status === 502);
  }
});

test('getSelfDeploy reads the contract fields of one self-deploy', async () => {
  const fake = fakeFetch(200, { id: DEPLOY_ID, state: 'succeeded', release_id: 'rel-9', watch: { result: 'passed', reason: null }, error: null, code: null });
  const status = await getSelfDeploy(CONNECTION, DEPLOY_ID, fake.fetch);
  assert.equal(fake.calls[0]?.url, `http://keg.test/api/services/bullpen/self-deploys/${DEPLOY_ID}`);
  assert.deepEqual(status, { id: DEPLOY_ID, state: 'succeeded', workbench_task_id: null, commit_sha: null, created_at: null, release_id: 'rel-9', watch_result: 'passed', watch_reason: null, error: null, code: null });
  await assert.rejects(getSelfDeploy(CONNECTION, '../x', fake.fetch));
});
