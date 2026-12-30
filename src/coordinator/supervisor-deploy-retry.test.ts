import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../store/redact.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { Notice } from '../messaging/notifier.js';
import type { LiveCheckOutcome } from './live-check.js';
import { upsertHold } from '../store/holds.js';
import { DEPLOY_RETRY_ACTION, retryPendingDeploys } from './deploy-retry.js';
import type { DeployRetryDeps } from './deploy-retry.js';
import { isBarredFromRedeploy } from '../dispatch-authority.js';
import { TICKET_ID, DONE_RESULT, PROTOTYPE_USER, makeHarness, dispatchAndWait, COORD_USER, patches } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';

const UNDEPLOYED = 'c'.repeat(40);

const DEPLOY_PENDING_RESULT = {
  status: 'blocked', summary: 'Added the pour timer', evidence: { commit: UNDEPLOYED },
  blocker_reason: 'Keg was busy, so the pour timer is not live yet', blocker_cause: 'dependency',
  deploy_failure: { code: 'deploy_pending', commit: UNDEPLOYED, job_id: 'job-7' },
};

const onMainAt = (head: string): FakeOptions['gitResult'] => (args) => {
  if (args[0] === 'ls-remote') return { code: 0, stdout: `${head}\trefs/heads/main\n` };
  return args.includes('log') ? { code: 128, stdout: '' } : undefined;
};

function deploySweep(h: Harness, ticket: { labels?: string[]; status?: string; action?: string; owner?: string; projectId?: string; fails?: 'refused' | 'lost response'; reviewedRelease?: 'proven' } = {}): { patches: Record<string, unknown>[]; comments: string[]; run: (minutesLater: number) => Promise<string[]> } {
  const patches: Record<string, unknown>[] = [];
  const comments: string[] = [];
  const workbench: DeployRetryDeps['workbench'] = {
    getTicketState: async (id) => ({
      ticket: { id, projectId: ticket.projectId ?? 'pour', title: 'Add pour timer', description: 'Timer', acceptance: 'Counts', status: ticket.status ?? 'blocked', priority: 2, version: 4, createdBy: 'bullpen-leon', labels: ticket.labels ?? [] },
      blocker: { cause: 'external_system', reason: 'r', resolutionOwner: ticket.owner ?? 'agent', resolutionAction: ticket.action ?? DEPLOY_RETRY_ACTION },
      rawBlocker: { resolution: { owner: ticket.owner ?? 'agent', action: ticket.action ?? DEPLOY_RETRY_ACTION } },
    }) as unknown as Awaited<ReturnType<DeployRetryDeps['workbench']['getTicketState']>>,
    updateTicket: async (_id, _version, patch) => {
      const fails = ticket.fails;
      delete ticket.fails;
      if (fails === 'refused') throw new WorkbenchError('version conflict', 409);
      if (fails === 'lost response') {
        ticket.status = 'ready';
        throw new WorkbenchError('workbench unreachable', 0);
      }
      patches.push(patch as Record<string, unknown>); return {} as Awaited<ReturnType<DeployRetryDeps['workbench']['updateTicket']>>;
    },
    comment: async (_id, body) => { comments.push(body); },
  };
  const projects = [{ name: 'overpour', workbenchProject: ticket.projectId ?? 'pour', deploy: { kind: 'keg' as const, kegService: 'overpour', deployCommand: ['keg', 'deploy'] }, reviewedRelease: ticket.reviewedRelease }] as unknown as DeployRetryDeps['projects'];
  const run = (minutesLater: number): Promise<string[]> => retryPendingDeploys({ db: h.db, redactor: new Redactor(), now: () => new Date(Date.now() + minutesLater * 60_000), projects, isBarred: (project, state) => isBarredFromRedeploy(project, state, projects), workbench });
  return { patches, comments, run };
}

const lastPatch = (h: Harness): Record<string, unknown> => h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as Record<string, unknown>;

test('BULLPEN-711: a deploy retry that lifts a wait on Kevin says why', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), results: [DEPLOY_PENDING_RESULT] });
  await dispatchAndWait(h);
  const sweep = deploySweep(h, { owner: 'user' });
  assert.deepEqual(await sweep.run(16), [TICKET_ID]);
  assert.deepEqual(sweep.patches, [{ status: 'ready', blocker: null, off_kevin_list: { withdrawn: `Commit ${UNDEPLOYED} is on main and only its deploy is left, which Bullpen runs again itself.` } }]);
});

test('BULLPEN-321: merged work whose deploy did not go out gets one deploy-only run, which the live check closes or blocks by name without paging', async () => {
  const notMet: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: the checker found the live release does not meet the ticket: not_met: Counts', cause: 'verification' };
  const cases: Array<[string, LiveCheckOutcome | undefined, string, RegExp]> = [
    ['live check passes', undefined, 'done', /Independent live check: passed\./],
    ['live check fails', notMet, 'blocked', /not_met: Counts/],
  ];
  for (const [label, liveCheck, status, evidence] of cases) {
    const notices: Notice[] = [];
    const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), results: [DEPLOY_PENDING_RESULT, { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: UNDEPLOYED } }], notify: async (notice) => { notices.push(notice); return 'sent'; }, ...(liveCheck === undefined ? {} : { liveCheck }) });
    await dispatchAndWait(h);
    assert.deepEqual(lastPatch(h)['blocker'], { cause: 'external_system', reason: DEPLOY_PENDING_RESULT.blocker_reason, resolution: { owner: 'agent', action: DEPLOY_RETRY_ACTION } }, label);
    const sweep = deploySweep(h);
    assert.deepEqual(await sweep.run(1), [], `${label}: waits before retrying`);
    assert.deepEqual(await sweep.run(16), [TICKET_ID], label);
    assert.deepEqual(sweep.patches, [{ status: 'ready', blocker: null }], label);
    assert.deepEqual(await sweep.run(32), [], `${label}: moved once`);
    await dispatchAndWait(h);
    assert.match(h.spawns[0]?.args[1] ?? '', /"code": "deploy_pending"/, label);
    assert.ok(!(h.spawns[0]?.args[1] ?? '').includes('## Resume: only the deploy is left'), label);
    assert.match(h.spawns[1]?.args[1] ?? '', new RegExp(`## Resume: only the deploy is left[^]*job job-7[^]*${UNDEPLOYED}[^]*first check job job-7 and Keg's newest release[^]*already live, do not deploy again`), label);
    assert.equal(h.liveChecks.length, 1, label);
    assert.equal(h.liveChecks[0]?.changedPaths, undefined, `${label}: the checker compares the acceptance, never skips as docs only`);
    const patch = lastPatch(h);
    assert.equal(patch['status'], status, label);
    assert.match(String(status === 'done' ? patch['result'] : (patch['blocker'] as Record<string, unknown>)['reason']), evidence, label);
    assert.deepEqual(await sweep.run(64), [], label);
    assert.deepEqual(notices, [], label);
  }
});

test('BULLPEN-321: a deploy that fails again the same day stays blocked for review', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT, ticketFields: { implementationModel: 'haiku' } });
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1, 'finished code is not retried on a stronger model');
  const sweep = deploySweep(h);
  assert.deepEqual(await sweep.run(16), [TICKET_ID]);
  await dispatchAndWait(h);
  const blocker = lastPatch(h)['blocker'] as { resolution: Record<string, unknown> };
  assert.equal(blocker.resolution['action'], 'Leon reviews');
  assert.deepEqual(await sweep.run(32), []);
});

test('BULLPEN-321: no deploy-only run is scheduled for work that is not ready to deploy by itself', async () => {
  const cases: Array<[string, FakeOptions]> = [
    ['a step for Kevin', { result: { ...DEPLOY_PENDING_RESULT, user_action: '1. Sign in' } }],
    ['a release that went live and failed', { result: { ...DEPLOY_PENDING_RESULT, deploy_failure: { code: 'health_failed', commit: UNDEPLOYED } } }],
    ['commit not on main', { result: DEPLOY_PENDING_RESULT, gitResult: onMainAt('d'.repeat(40)) }],
    ['no full commit', { result: { ...DEPLOY_PENDING_RESULT, deploy_failure: { code: 'deploy_pending', commit: 'abc1234' } } }],
    ['held by label', { result: DEPLOY_PENDING_RESULT, ticketLabels: ['security'] }],
  ];
  for (const [label, options] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), ...options });
    await dispatchAndWait(h);
    assert.doesNotMatch(JSON.stringify(h.wbCalls.filter((c) => c.method === 'updateTicket')), new RegExp(DEPLOY_RETRY_ACTION), label);
  }
});

test('BULLPEN-321: a waiting deploy is not rerun on a held or labelled ticket, or one that moved on', async () => {
  const cases: Array<[string, Parameters<typeof deploySweep>[1], boolean]> = [
    ['held', {}, true],
    ['labelled', { labels: ['hold'] }, false],
    ['kept from Bullpen', { labels: ['no-bullpen'] }, false],
    ['moved on', { status: 'ready' }, false],
    ['blocked for another reason', { action: 'Leon reviews' }, false],
    ['protected project', { projectId: 'infra' }, false],
  ];
  for (const [label, ticket, held] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT });
    await dispatchAndWait(h);
    assert.equal((lastPatch(h)['blocker'] as { resolution: Record<string, unknown> }).resolution['action'], DEPLOY_RETRY_ACTION, `${label} ${JSON.stringify(h.events().filter((e) => e.kind === 'warn' || e.kind === 'error'))}`);
    if (held) upsertHold(h.db, { ticket: TICKET_ID, reason: 'wait', setBy: 'kevin', setAt: new Date().toISOString(), untilIso: undefined });
    const sweep = deploySweep(h, ticket);
    assert.deepEqual(await sweep.run(16), [], label);
    assert.deepEqual(sweep.patches, [], label);
  }
});

const RESUME_HEADING = '## Resume: only the deploy is left';

const promptOf = (h: Harness, spawn: number): string => h.spawns[spawn]?.args[1] ?? '';

test('BULLPEN-321: the deploy-only note stays until a run reports, so a run that never reached the coordinator cannot lead to a second deploy', async () => {
  const stuck = { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'the release is broken' };
  const options: FakeOptions = { fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), results: [DEPLOY_PENDING_RESULT, DONE_RESULT, stuck, stuck], failSecret: 'github-token', failSecretAfterReads: Number.MAX_SAFE_INTEGER };
  const h = makeHarness(options);
  await dispatchAndWait(h);
  await deploySweep(h).run(16);
  options.failSecretAfterReads = 0;
  const failed = await dispatchAndWait(h);
  assert.equal(h.runRow(failed)?.['outcome'], 'setup_failed');
  delete options.failSecret;
  await dispatchAndWait(h);
  assert.ok(promptOf(h, 1).includes(RESUME_HEADING), 'the run after the failed start is still told');
  await dispatchAndWait(h);
  assert.ok(!promptOf(h, 2).includes(RESUME_HEADING), 'a reported result ends the note');
});

test('BULLPEN-321: a failed or unanswered ticket update keeps both the deploy-only note and the once limit', async () => {
  const cases: Array<['refused' | 'lost response', number]> = [['refused', 1], ['lost response', 0]];
  for (const [fails, movedLater] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT });
    await dispatchAndWait(h);
    const sweep = deploySweep(h, { fails });
    assert.deepEqual(await sweep.run(16), [], fails);
    assert.equal((await sweep.run(32)).length, movedLater, fails);
    await dispatchAndWait(h);
    assert.ok(promptOf(h, 1).includes(RESUME_HEADING), fails);
    assert.equal((lastPatch(h)['blocker'] as { resolution: Record<string, unknown> }).resolution['action'], 'Leon reviews', fails);
  }
});

test('BULLPEN-321: a ticket that gets a hold label while its deploy waits is rerun once the label is gone', async () => {
  for (const label of ['hold', 'on-hold']) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT });
    await dispatchAndWait(h);
    const ticket = { labels: [label] };
    const sweep = deploySweep(h, ticket);
    assert.deepEqual(await sweep.run(16), [], label);
    ticket.labels = [];
    assert.deepEqual(await sweep.run(32), [TICKET_ID], label);
  }
});

test('BULLPEN-321: a protected, held or prototype project keeps the stronger-model retry and is not told Bullpen reruns the deploy', async () => {
  const cases: Array<[string, FakeOptions, boolean, number]> = [
    ['protected project, already on the strongest model', { overpourWorkbenchProject: 'bench', claimProjectId: 'bench' }, false, 1],
    ['held by a label', { ticketLabels: ['security'], claimLabels: ['security'] }, false, 2],
    ['held in Bullpen', {}, true, 2],
    ['prototype', { overpourPrototype: 'films', coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER }, false, 2],
  ];
  for (const [label, options, held, attempts] of cases) {
    const h: Harness = makeHarness({
      fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT, ticketFields: { implementationModel: 'haiku' }, ...options,
      onGit: async (args) => {
        if (held && args[0] === 'worktree' && args[1] === 'add') upsertHold(h.db, { ticket: TICKET_ID, reason: 'wait', setBy: 'kevin', setAt: new Date().toISOString(), untilIso: undefined });
      },
    });
    await dispatchAndWait(h, false);
    assert.equal(h.spawns.length, attempts, label);
    assert.doesNotMatch(promptOf(h, 0), /deploy_pending/, label);
  }
});

test('BULLPEN-720: a deploy retry still pending when Bullpen takes over the releases goes to Leon instead of waiting forever', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', gitResult: onMainAt(UNDEPLOYED), result: DEPLOY_PENDING_RESULT });
  await dispatchAndWait(h);
  const sweep = deploySweep(h, { reviewedRelease: 'proven' });
  assert.deepEqual(await sweep.run(16), []);
  const [patch, ...more] = sweep.patches;
  assert.equal(more.length, 0);
  assert.equal((patch?.['blocker'] as { cause: string }).cause, 'verification');
  assert.match((patch?.['blocker'] as { reason: string }).reason, /releases overpour itself/);
});
