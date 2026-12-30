import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeliveryRecord } from '../clients/workbench.js';
import { isBarredFromRedeploy } from '../dispatch-authority.js';
import { Redactor } from '../store/redact.js';
import { DEPLOY_RETRY_ACTION, retryPendingDeploys } from './deploy-retry.js';
import type { DeployRetryDeps } from './deploy-retry.js';
import { DONE_RESULT, MAIN_BEFORE, PR_DONE_RESULT, TICKET_ID, dispatchAndWait, mainListing, makeHarness, patches, prHarness, pullView } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';

const MERGED = 'a'.repeat(40);
const KEG_DEPLOY = { kind: 'keg' as const, kegService: 'overpour', deployCommand: ['npm', 'run', 'homelab:deploy'] };
const MERGED_PULL = pullView({ state: 'closed', merged: true, mergeCommitSha: MERGED });
const DEPLOYED = { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: MERGED } };

function kegPrHarness(options: Partial<FakeOptions> = {}): Harness {
  return prHarness({ overpourDeploy: KEG_DEPLOY, gitResult: mainListing([MAIN_BEFORE]), pullViews: [pullView(), MERGED_PULL], ...options });
}

const listing = mainListing([MAIN_BEFORE]);
const mergedOnMain: NonNullable<FakeOptions['gitResult']> = (args) => (args.includes(`${MERGED}^{commit}`) ? { code: 0, stdout: MERGED } : listing(args));

async function sweep(h: Harness): Promise<string[]> {
  const projects = [{ name: 'overpour', workbenchProject: 'pour', deploy: KEG_DEPLOY }] as unknown as DeployRetryDeps['projects'];
  const workbench: DeployRetryDeps['workbench'] = {
    getTicketState: async () => {
      const patch = patches(h).at(-1) ?? {};
      const blocker = patch['blocker'] as { resolution: { action: string } } | null;
      return {
        ticket: { id: TICKET_ID, status: patch['status'], version: 5, labels: [] },
        blocker: blocker === null ? undefined : { resolutionAction: blocker.resolution.action },
      } as unknown as Awaited<ReturnType<DeployRetryDeps['workbench']['getTicketState']>>;
    },
    updateTicket: async () => ({}) as Awaited<ReturnType<DeployRetryDeps['workbench']['updateTicket']>>,
    comment: async () => {},
  };
  return retryPendingDeploys({
    db: h.db, redactor: new Redactor(), now: () => new Date(Date.now() + 16 * 60_000), projects,
    isBarred: (project, ticket) => isBarredFromRedeploy(project, ticket, projects), workbench,
  });
}

const scheduled = (h: Harness): number => h.events().filter((e) => e.kind === 'blocked' && e.payload['deployRetryCommit'] === MERGED).length;

function mergeSeenAgain(h: Harness, runId: string): void {
  h.db.prepare('INSERT INTO pr_watches (run_id, project, ticket, pr_url, since, unreachable_since) VALUES (?, ?, ?, ?, ?, NULL)')
    .run(runId, 'overpour', TICKET_ID, 'https://github.com/keving3ng/overpour/pull/12', new Date().toISOString());
}

async function mergeThePull(options: Partial<FakeOptions> = {}): Promise<{ h: Harness; runId: string }> {
  const h = kegPrHarness(options);
  const runId = await dispatchAndWait(h);
  await h.sup.recheckPullRequests();
  return { h, runId };
}

test('BULLPEN-620: a merged PR on a Keg service is deployed once by a deploy-only run, then live checked', async () => {
  const { h, runId } = await mergeThePull({ results: [PR_DONE_RESULT, DEPLOYED] });
  const waiting = patches(h).at(-1)?.['blocker'] as { resolution: { action: string } };
  assert.equal(waiting.resolution.action, DEPLOY_RETRY_ACTION);
  assert.equal(h.liveChecks.length, 0, 'nothing is checked before it is deployed');
  assert.equal(h.spawns[0]?.kegTokenValue, '', 'the run that only opens the PR gets no Keg credential');

  mergeSeenAgain(h, runId);
  await h.sup.recheckPullRequests();
  assert.equal(scheduled(h), 1, 'the same merge seen again schedules nothing');
  assert.deepEqual(await sweep(h), [TICKET_ID]);
  assert.deepEqual(await sweep(h), []);

  await dispatchAndWait(h);
  const prompt = h.spawns[1]?.args[1] ?? '';
  assert.match(prompt, /git checkout --detach origin\/main[^]*npm run homelab:deploy/);
  assert.doesNotMatch(prompt, /gh pr create/);
  assert.notEqual(h.spawns[1]?.kegTokenValue, '');
  assert.equal(h.liveChecks.length, 1);
  assert.equal(h.liveChecks[0]?.commit, MERGED);
  assert.equal(patches(h).at(-1)?.['status'], 'done');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
  assert.deepEqual(await sweep(h), []);
});

test('BULLPEN-772: a document that failed to file before the merge still holds the ticket after its deploy-only run', async () => {
  const proposal = { path: 'docs/specs/idea.md', title: 'Idea to prototype' };
  const { h } = await mergeThePull({ results: [{ ...PR_DONE_RESULT, proposal }, DEPLOYED], proposalOutcome: new Error('HTTP 503') });
  assert.deepEqual(await sweep(h), [TICKET_ID], 'the merge is still deployed');
  await dispatchAndWait(h);
  assert.equal(h.liveChecks.length, 1);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.match(JSON.stringify(patches(h).at(-1)), /could not file docs\/specs\/idea\.md in Workbench: HTTP 503/);
});

test('BULLPEN-620: a restart after the ticket was written but before the deploy was recorded still schedules it', async () => {
  const { h, runId } = await mergeThePull();
  const writesBefore = patches(h).length;
  h.db.prepare("DELETE FROM events WHERE kind = 'blocked'").run();
  mergeSeenAgain(h, runId);
  await h.sup.recheckPullRequests();
  assert.equal(scheduled(h), 1);
  assert.equal(patches(h).length, writesBefore);
  assert.deepEqual(await sweep(h), [TICKET_ID]);
});

test('BULLPEN-620: a failed deploy leaves the ticket blocked with the reason and is not rerun', async () => {
  const failed = { status: 'blocked', summary: 'Deploy failed', evidence: { commit: MERGED }, blocker_reason: 'the release failed its health check' };
  const { h } = await mergeThePull({ results: [PR_DONE_RESULT, failed] });
  await sweep(h);
  await dispatchAndWait(h);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.ok(h.events().some((e) => e.kind === 'blocked' && String(e.payload['reason']).includes('failed its health check')));
  assert.deepEqual(await sweep(h), []);
  assert.equal(h.spawns.length, 2);
});

test('BULLPEN-620: a ticket Bullpen may not deploy is blocked as merged but not deployed', async () => {
  const labels: string[] = [];
  const h = kegPrHarness({ ticketLabels: labels });
  await dispatchAndWait(h);
  labels.push('hold');
  await h.sup.recheckPullRequests();
  const blocker = patches(h).at(-1)?.['blocker'] as { reason: string; resolution: { action: string } };
  assert.match(blocker.reason, /merged but is not deployed/);
  assert.notEqual(blocker.resolution.action, DEPLOY_RETRY_ACTION);
  assert.equal(scheduled(h), 0);
});

test('BULLPEN-620: a push-mode Keg service keeps its credential and deploys in its own run', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(h);
  assert.notEqual(h.spawns[0]?.kegTokenValue, '');
  assert.match(h.spawns[0]?.args[1] ?? '', /npm run homelab:deploy/);
  assert.equal(patches(h).at(-1)?.['status'], 'done');
  assert.ok(!h.events().some((e) => e.payload['deployRetryCommit'] !== undefined));
});

test('BULLPEN-620: one deploy intent grants one run a credential, even when that run ends without a result', async () => {
  const { h } = await mergeThePull({ results: [PR_DONE_RESULT, { unreadable: true }, PR_DONE_RESULT] });
  await sweep(h);
  await dispatchAndWait(h);
  await dispatchAndWait(h);
  assert.equal(h.spawns[2]?.kegTokenValue, '');
  assert.match(h.spawns[2]?.args[1] ?? '', /gh pr create/);
  assert.doesNotMatch(h.spawns[2]?.args[1] ?? '', /only the deploy is left/);
});

test('BULLPEN-620: an old or barred deploy intent gives a normal PR run with no credential', async () => {
  const labels: string[] = [];
  const cases: [string, (h: Harness) => void][] = [
    ['old', (h) => void h.db.prepare("UPDATE events SET ts = '2000-01-01T00:00:00.000Z' WHERE kind = 'ticket_decision'").run()],
    ['ask-first label', () => void labels.push('security')],
  ];
  for (const [label, block] of cases) {
    labels.length = 0;
    const { h } = await mergeThePull({ ticketLabels: labels, results: [PR_DONE_RESULT, PR_DONE_RESULT] });
    await sweep(h);
    block(h);
    await dispatchAndWait(h, false);
    assert.equal(h.spawns[1]?.kegTokenValue, '', label);
    assert.match(h.spawns[1]?.args[1] ?? '', /gh pr create/, label);
    assert.ok(h.events().some((e) => e.kind === 'warn' && e.payload['stage'] === 'deploy_only'), label);
  }
});

test('BULLPEN-620: a PR already merged when the run hands it off is deployed, not marked done', async () => {
  const h = kegPrHarness({ pullViews: [MERGED_PULL], results: [PR_DONE_RESULT, DEPLOYED] });
  await dispatchAndWait(h);
  const blocker = patches(h).at(-1)?.['blocker'] as { resolution: { action: string } };
  assert.equal(blocker.resolution.action, DEPLOY_RETRY_ACTION);
  assert.ok(!h.events().some((e) => e.kind === 'done'));
  assert.deepEqual(await sweep(h), [TICKET_ID]);
  await dispatchAndWait(h);
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('BULLPEN-620: a rerun that hands off an already deployed merge gets no second deploy', async () => {
  const { h } = await mergeThePull({ results: [PR_DONE_RESULT, DEPLOYED, PR_DONE_RESULT] });
  await sweep(h);
  await dispatchAndWait(h);
  await dispatchAndWait(h);
  const blocker = patches(h).at(-1)?.['blocker'] as { reason: string; resolution: { action: string } };
  assert.match(blocker.reason, /already scheduled[^]*by hand/);
  assert.notEqual(blocker.resolution.action, DEPLOY_RETRY_ACTION);
  assert.equal(scheduled(h), 1);
  assert.deepEqual(await sweep(h), []);
});

test('BULLPEN-620: a run on a PR-mode Keg service cannot schedule its own deploy by reporting one as pending', async () => {
  const pending = { status: 'blocked', summary: 'Keg busy', evidence: { commit: MERGED }, blocker_reason: 'Keg was busy', deploy_failure: { code: 'deploy_pending', commit: MERGED } };
  const h = kegPrHarness({ results: [pending, PR_DONE_RESULT] });
  await dispatchAndWait(h);
  const blocker = patches(h).at(-1)?.['blocker'] as { resolution: { action: string } };
  assert.notEqual(blocker.resolution.action, DEPLOY_RETRY_ACTION);
  assert.equal(scheduled(h), 0);
  assert.deepEqual(await sweep(h), []);
  assert.doesNotMatch(h.spawns[0]?.args[1] ?? '', /deploy_pending/);
});

test('BULLPEN-620: a deploy intent that no merge created grants no credential', async () => {
  const h = kegPrHarness({ results: [PR_DONE_RESULT] });
  h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'bullpen', 'ticket_decision', ?, ?)")
    .run(new Date().toISOString(), TICKET_ID, JSON.stringify({ source: 'deploy_retry', result: 'intent', commit: MERGED }));
  await dispatchAndWait(h);
  assert.equal(h.spawns[0]?.kegTokenValue, '');
  assert.match(h.spawns[0]?.args[1] ?? '', /gh pr create/);
});

test('BULLPEN-620: a deploy-only run that needs a Keg config change asks for a manual deploy', async () => {
  const refused = { status: 'blocked', summary: 'Keg refused', evidence: { commit: MERGED }, blocker_reason: 'Keg needs a config change', deploy_failure: { code: 'configuration_change_required', request: 'INFRA-9', commit: MERGED } };
  const { h } = await mergeThePull({ results: [PR_DONE_RESULT, refused] });
  await sweep(h);
  await dispatchAndWait(h);
  const prompt = h.spawns[1]?.args[1] ?? '';
  assert.doesNotMatch(prompt, /reruns only the deploy once|work the ticket normally|"code": "deploy_pending"/);
  const patch = patches(h).at(-1) ?? {};
  assert.equal(patch['depends_on'], undefined);
  assert.match(String((patch['blocker'] as Record<string, unknown>)['reason']), /INFRA-9[^]*by hand/);
});

test('BULLPEN-620: a merged revert pull request is deployed too, and within a day of the first deploy it is blocked for a manual one', async () => {
  const revert = { headRef: `revert/${TICKET_ID}` };
  const fresh = kegPrHarness({ pullViews: [pullView(revert), pullView({ ...revert, state: 'closed', merged: true, mergeCommitSha: MERGED })] });
  await dispatchAndWait(fresh);
  await fresh.sup.recheckPullRequests();
  assert.equal(scheduled(fresh), 1);
  assert.deepEqual(await sweep(fresh), [TICKET_ID]);

  const reverted = pullView({ ...revert, state: 'closed', merged: true, mergeCommitSha: 'b'.repeat(40) });
  const { h } = await mergeThePull({ pullViews: [pullView(), MERGED_PULL, reverted], results: [PR_DONE_RESULT, DEPLOYED, PR_DONE_RESULT] });
  await sweep(h);
  await dispatchAndWait(h);
  await dispatchAndWait(h);
  const patch = patches(h).at(-1) ?? {};
  assert.equal(patch['status'], 'blocked');
  assert.match(String((patch['blocker'] as Record<string, unknown>)['reason']), new RegExp(`${'b'.repeat(40)}[^]*by hand`));
  assert.deepEqual(await sweep(h), []);
});

test('BULLPEN-614: a pull request run records its delivery once, at the merge, only when Bullpen saw its tests pass', async () => {
  const plain = { overpourDeploy: { kind: 'none' as const } };
  const closed = pullView({ state: 'closed' });
  const cases: [string, Partial<FakeOptions>, [string, string, string][], number][] = [
    ['merged later', plain, [[MERGED, 'main', 'healthy']], 0],
    ['already merged at the hand-off', { ...plain, pullViews: [MERGED_PULL], gitResult: mergedOnMain }, [[MERGED, 'main', 'healthy']], 0],
    ['merged later, deploy still to run', {}, [[MERGED, 'main', 'unknown']], 0],
    ['already merged at the hand-off, deploy still to run', { pullViews: [MERGED_PULL], gitResult: mergedOnMain }, [[MERGED, 'main', 'unknown']], 0],
    ['last test run failed', { ...plain, fixture: 'stream-suite-failed.jsonl' }, [], 1],
    ['no test run seen', { ...plain, fixture: 'stream-read-done.jsonl' }, [], 1],
    ['closed unmerged', { ...plain, pullViews: [pullView(), closed] }, [], 0],
    ['still open', { ...plain, pullViews: [pullView()] }, [], 0],
  ];
  for (const [name, options, expected, untested] of cases) {
    const { h } = await mergeThePull(options);
    await h.sup.recheckPullRequests();
    const deliveries = h.auditCalls.filter((call) => call.kind === 'delivery').map((call) => call.record as DeliveryRecord);
    assert.deepEqual(deliveries.map((record) => [record.commitSha, record.branch, record.healthStatus]), expected, name);
    assert.equal(h.events().filter((event) => event.payload['stage'] === 'untested_delivery').length, untested, name);
  }
});

test('BULLPEN-614: a merge delivery Workbench refuses is a warn event and the ticket still finishes', async () => {
  const { h, runId } = await mergeThePull({ overpourDeploy: { kind: 'none' }, auditFails: true });
  assert.equal(patches(h).at(-1)?.['status'], 'done');
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.ok(h.events().some((event) => event.kind === 'warn' && event.payload['stage'] === 'workbench_audit' && String(event.payload['message']).startsWith('record_delivery failed')));
});
