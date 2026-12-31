import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { WorkbenchTicket } from '../../clients/workbench.js';
import type { ProjectConfig, ProjectDeploy } from '../../config.js';
import { Redactor } from '../../store/redact.js';
import { activeDeployRetry, DEPLOY_RETRY_ACTION, retryPendingDeploys } from '../deploy-retry.js';
import { writeLiveOverride } from '../../store/live-overrides.js';
import { listRecentRuns } from '../../store/runs.js';
import {
  COMMITTED_RESULT, COORD_USER, GUARDED_USER, lastBlocker, makeHarness, patches, PROJECT_REPO, QUEUE_DISPATCH, recordingPacer, SELF_DEPLOY_PROJECT_DEPLOY, TICKET_ID,
} from '../supervisor-harness.test.js';
import type { FakeOptions, Harness } from '../supervisor-harness.test.js';
import type { Job } from './contract.js';
import type { RemoteRuntime } from './remote-attempt.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const RETURNED = 'commits made on beckwith';

const PUSHED = 'e'.repeat(40);
const KEG: ProjectDeploy = { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'homelab:deploy'] };

interface Queued {
  job: Job;
  target: string | undefined;
  takesCommits: boolean | undefined;
}

function fakeRuntime(queued: Queued[], finished: () => boolean = () => true, reported?: unknown): RemoteRuntime {
  const committed = { result: JSON.stringify(COMMITTED_RESULT), bundle: Buffer.from(RETURNED).toString('base64') };
  const files = reported === undefined ? committed : { result: JSON.stringify(reported) };
  const exit = { seq: 1, kind: 'exit' as const, code: 0, stderrTail: '', files };
  return {
    intake: {
      queueRun: (_runId, _image, job, target, takesCommits) => { queued.push({ job, target, takesCommits }); },
      stopRun: () => undefined,
      readRun: (runId, afterSeq = 0) => ({ runId, imageDigest: '', launcherId: 'beckwith', state: 'confirmed', started: true, ackedThrough: 1, lostReason: undefined, records: finished() && afterSeq < 1 ? [exit] : [] }),
      readyPollAt: () => NOW.getTime(),
    },
    now: () => Date.now(),
    pollMs: 5,
    queueWaitMs: 60_000,
    stopConfirmMs: 60_000,
  };
}

interface Dispatched {
  h: Harness;
  queued: Queued[];
  returned: string[];
  guardedGit: string[][];
}

async function dispatch(t: TestContext, options: Partial<FakeOptions>, prepare: (h: Harness) => void = () => undefined): Promise<Dispatched> {
  const queued: Queued[] = [];
  const returned: string[] = [];
  const guardedGit: string[][] = [];
  const h: Harness = makeHarness({
    fixture: 'stream-ok.jsonl', result: COMMITTED_RESULT, overpourDeploy: { kind: 'none' }, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER, now: NOW,
    beckwithProjects: ['overpour'], containerRuns: () => fakeRuntime(queued), ticketFields: { workType: 'planned' },
    gitResult: (args) => {
      guardedGit.push(args);
      if (args.includes('ls-remote')) return { code: 0, stdout: `${'3'.repeat(40)}\trefs/heads/main` };
      if (args.includes('merge-base')) return { code: 0, stdout: '3'.repeat(40) };
      return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
    },
    onGuardedPush: () => {
      const path = h.guardedInputs.at(-1)?.returnedBundlePath;
      if (path !== undefined) returned.push(readFileSync(path, 'utf8'));
    },
    ...options,
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
  prepare(h);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true, guard.ok ? '' : guard.reason);
  await h.sup.whenIdle(guard.runId ?? '');
  return { h, queued, returned, guardedGit };
}

function running(target: string | null): (h: Harness) => void {
  return (h) => {
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, launcher_target) VALUES ('other', 'second', 'POUR-9', 0, 'running', ?, ?)")
      .run(NOW.toISOString(), target);
  };
}

test('BULLPEN-661: a coding run on beckwith is marked for Bullpen to push, and its returned commits are pushed without reaching a worktree', async (t) => {
  const { h, queued, returned, guardedGit } = await dispatch(t, {});
  assert.deepEqual(queued.map((run) => [run.target, run.takesCommits]), [['beckwith', true]]);
  assert.match(queued[0]?.job.prompt ?? '', /Bullpen, not you, pushes this project's work/);
  assert.deepEqual({ ...h.db.prepare('SELECT launcher_target, bullpen_pushes FROM runs').get() }, { launcher_target: 'beckwith', bullpen_pushes: 1 });
  assert.deepEqual(returned, [RETURNED]);
  assert.ok(h.guardedInputs[0]?.deniedPatterns.includes('**/.claude/**'));
  assert.equal(guardedGit.some((args) => args.includes('reset')), false);
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('BULLPEN-725: a run names its server while it runs, after it ended and in its Workbench dispatch record', async (t) => {
  const cases: Array<[string, string[] | undefined, number]> = [['beckwith', ['overpour'], 0], ['jonas', undefined, 1]];
  for (const [server, beckwithProjects, localRuns] of cases) {
    const whileRunning: unknown[] = [];
    let started: Harness | undefined;
    const { h } = await dispatch(t, {
      beckwithProjects, onDispatchAudit: () => whileRunning.push(started?.sup.activeRuns().map((run) => run.server), started?.sup.localRunCount()),
    }, (harness) => { started = harness; });
    assert.deepEqual(whileRunning, [[server], localRuns], `${server}: running`);
    assert.deepEqual(listRecentRuns(h.db, { limit: 5 }).map((run) => run.server), [server], `${server}: ended`);
    assert.deepEqual(h.auditCalls.filter((call) => call.kind === 'dispatch').map((call) => 'server' in call.record && call.record.server), [server], `${server}: Workbench`);
  }
});

test('BULLPEN-838: coding goes to beckwith on every deploy but a Keg one that merges through pull requests', async (t) => {
  const cases: Array<[string, Partial<FakeOptions>, boolean]> = [
    ['no deploy', {}, true],
    ['pull request on a push deploy', { overpourDeploy: { kind: 'push' }, overpourDelivery: 'pr' }, true],
    ['push deploy', { overpourDeploy: { kind: 'push' } }, true],
    ['keg', { overpourDeploy: KEG }, true],
    ['keg through pull requests', { overpourDeploy: KEG, overpourDelivery: 'pr' }, false],
    ['no guarded user', { guardedCoordUser: undefined }, false],
  ];
  for (const [name, options, goes] of cases) {
    const { queued } = await dispatch(t, options);
    assert.equal(queued.length, goes ? 1 : 0, name);
  }
});

const beckwithTargetOf = async (h: Harness, ticket: Partial<WorkbenchTicket>, workType = 'planned'): Promise<unknown> => {
  const project = { name: 'overpour', workbenchProject: 'pour', repo: PROJECT_REPO, deploy: KEG } as ProjectConfig;
  await h.sup.checkBeckwithAccess(project);
  return h.sup.beckwithTargetFor(project, workType, { id: TICKET_ID, projectId: 'pour', labels: [], ...ticket } as unknown as WorkbenchTicket);
};

const blockedEvent = (h: Harness): Record<string, unknown> | undefined => h.events().filter((event) => event.kind === 'blocked').at(-1)?.payload;

const blockerAction = (h: Harness): unknown => (patches(h).at(-1)?.['blocker'] as { resolution: { action: string } } | undefined)?.resolution.action;

const scheduledDeploys = (h: Harness): unknown[] => h.events().filter((event) => event.payload['deployRetryCommit'] !== undefined).map((event) => event.payload['deployRetryCommit']);

async function sweepDeploys(h: Harness): Promise<string[]> {
  const projects = [{ name: 'overpour', workbenchProject: 'pour', deploy: KEG }] as unknown as ProjectConfig[];
  const blocker = patches(h).at(-1)?.['blocker'] as { resolution: { action: string } };
  const state = { ticket: { id: TICKET_ID, status: 'blocked', version: 5, labels: [] }, blocker: { resolutionAction: blocker.resolution.action } };
  return retryPendingDeploys({
    db: h.db, redactor: new Redactor(), now: () => new Date(Date.now() + 60 * 60_000), projects, isBarred: () => false,
    workbench: { getTicketState: async () => state as never, updateTicket: async () => ({}) as never, comment: async () => {} },
  });
}

test('BULLPEN-838: commits Bullpen pushes for a Keg service are deployed once by a run on jonas, also after a restart', async (t) => {
  const { h, queued } = await dispatch(t, { overpourDeploy: KEG });
  for (const pattern of ['**/scripts/**', '**/deploy/**']) assert.ok(h.guardedInputs[0]?.deniedPatterns.includes(pattern), pattern);
  assert.match(queued[0]?.job.prompt ?? '', /Bullpen deploys what it pushes, after this run/);
  assert.deepEqual(scheduledDeploys(h), [PUSHED]);
  assert.match(JSON.stringify(patches(h).at(-1)), /deploys it once/);
  assert.equal(blockerAction(h), DEPLOY_RETRY_ACTION);
  assert.equal(blockedEvent(h)?.['shipsOnRelease'], undefined, 'no Bullpen release ships it');
  assert.equal(h.events().some((event) => event.payload['stage'] === 'release_wait'), false, 'a queued deploy is not treated as waiting for a Bullpen release');
  assert.equal(await beckwithTargetOf(h, {}), undefined, 'a deploy is queued');
  assert.deepEqual(await sweepDeploys(h), [TICKET_ID]);
  for (const workType of ['planned', 'research']) assert.equal(await beckwithTargetOf(h, {}, workType), undefined, `${workType} with an open deploy intent`);

  const restarted = h.restart();
  t.after(() => restarted.stopBackgroundChecks());
  const guard = await restarted.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await restarted.whenIdle(guard.ok ? guard.runId ?? '' : '');
  assert.equal(queued.length, 1, 'the deploy run stays on jonas');
  assert.notEqual(h.spawns[0]?.kegTokenValue, '');
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /Do not change code[^]*npm run homelab:deploy[^]*## Resume: only the deploy is left/);
  assert.equal(activeDeployRetry(h.db, TICKET_ID), undefined);
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('BULLPEN-838: a push that is held, or a ticket barred by the time it lands, schedules no deploy and stays in review', async (t) => {
  const labels: string[] = [];
  const cases: Array<[string, Partial<FakeOptions>, RegExp]> = [
    ['held', { guardedOutcome: { kind: 'denied', commit: PUSHED, base: '3'.repeat(40), paths: ['scripts/a.sh'], matches: ['scripts/a.sh'] } }, /denied paths/],
    ['barred', { ticketLabels: labels, onGuardedPush: () => { labels.push('hold'); } }, /may not deploy this ticket on its own/],
  ];
  for (const [name, options, reason] of cases) {
    const { h } = await dispatch(t, { overpourDeploy: KEG, ...options });
    assert.deepEqual(scheduledDeploys(h), [], name);
    assert.match(JSON.stringify(patches(h).at(-1)), reason, name);
    assert.equal(blockerAction(h), 'Leon reviews', name);
    assert.deepEqual([blockedEvent(h)?.['shipsOnRelease'], blockedEvent(h)?.['cause'] === 'release'], [undefined, false], name);
  }
});

test('BULLPEN-838: a ticket stays on jonas for coding until a run there finishes after its undeployed push', async (t) => {
  const labels: string[] = [];
  const { h, queued } = await dispatch(t, { overpourDeploy: KEG, ticketLabels: labels, onGuardedPush: () => { labels.push('hold'); } });
  labels.length = 0;
  assert.equal(await beckwithTargetOf(h, {}), undefined, 'the hold was lifted, but the push is still not deployed');
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await h.sup.whenIdle(guard.ok ? guard.runId ?? '' : '');
  assert.deepEqual([queued.length, h.spawns.length, patches(h).at(-1)?.['status']], [1, 1, 'done']);
  assert.deepEqual(await beckwithTargetOf(h, {}), { bullpenPushes: true });
});

test('BULLPEN-838: a ticket Bullpen may not deploy is not sent to beckwith to code on a Keg service', async (t) => {
  const { h } = await dispatch(t, { overpourDeploy: KEG, ticketFields: { workType: 'research' } });
  assert.deepEqual(await beckwithTargetOf(h, {}), { bullpenPushes: true });
  assert.equal(await beckwithTargetOf(h, { projectId: 'bullpen' }), undefined);
  assert.deepEqual(await beckwithTargetOf(h, { projectId: 'bullpen' }, 'research'), { bullpenPushes: false });
});

test('BULLPEN-838: a restart after Bullpen pushed beckwith commits for a Keg service still schedules the deploy', async (t) => {
  let pushed = (): void => undefined;
  const reached = new Promise<void>((resolve) => { pushed = resolve; });
  let crashed = false;
  const queued: Queued[] = [];
  const h: Harness = makeHarness({
    fixture: 'stream-ok.jsonl', result: COMMITTED_RESULT, overpourDeploy: KEG, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER, now: NOW,
    beckwithProjects: ['overpour'], containerRuns: () => fakeRuntime(queued), ticketFields: { workType: 'planned' },
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${PUSHED}\trefs/heads/main\n` };
      return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
    },
    onPushStarted: async () => {
      if (crashed) return;
      crashed = true;
      pushed();
      await new Promise<void>(() => undefined);
    },
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
  const keepAlive = setInterval(() => undefined, 5);
  await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await reached;
  clearInterval(keepAlive);
  const next = h.restart();
  await next.reconcileOnStartup();
  await next.stopBackgroundChecks();
  assert.deepEqual(scheduledDeploys(h), [PUSHED]);
  assert.notEqual(patches(h).at(-1)?.['status'], 'done');
});

test('BULLPEN-838: a run goes to beckwith only when its GitHub token can read the repository, and says so once', async (t) => {
  const cases: Array<[string, () => { code: number; stdout: string }, number]> = [
    ['readable', () => ({ code: 0, stdout: `${'3'.repeat(40)}\trefs/heads/main` }), 0],
    ['token refused', () => ({ code: 128, stdout: '' }), 1],
    ['network down', () => { throw new Error('could not resolve host'); }, 1],
  ];
  for (const [name, answer, warned] of cases) {
    const queued: Queued[] = [];
    const h = makeHarness({
      fixture: 'stream-ok.jsonl', result: COMMITTED_RESULT, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER, now: NOW,
      beckwithProjects: ['overpour'], containerRuns: () => fakeRuntime(queued), ticketFields: { workType: 'research' },
      gitResult: (args) => {
        if (args[0] === 'ls-remote' && args.length === 3) return answer();
        return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
      },
    });
    t.after(() => h.sup.stopBackgroundChecks());
    writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
    assert.equal(await beckwithTargetOf(h, {}, 'research') === undefined, warned === 1, name);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
      await h.sup.whenIdle(guard.ok ? guard.runId ?? '' : '');
    }
    assert.deepEqual([queued.length, h.spawns.length], warned === 1 ? [0, 2] : [2, 0], name);
    const warnings = h.events().filter((event) => event.kind === 'warn' && event.payload['stage'] === 'beckwith');
    assert.equal(warnings.length, warned, name);
    assert.doesNotMatch(JSON.stringify(h.events()), /github-beckwith-read-only-value/, name);
  }
});

test('BULLPEN-838: a report run on beckwith schedules no deploy and pushes nothing', async (t) => {
  const failed = { ...COMMITTED_RESULT, status: 'blocked', blocker_reason: 'Keg was busy', deploy_failure: { code: 'deploy_pending', commit: PUSHED } };
  const cases: Array<[string, Partial<FakeOptions>, unknown]> = [
    ['deploy claim on a Keg service', { overpourDeploy: KEG }, failed],
    ['guarded project', { overpourDeniedPaths: ['secret/**'] }, COMMITTED_RESULT],
  ];
  for (const [name, options, reported] of cases) {
    const reports: Queued[] = [];
    const { h } = await dispatch(t, {
      ticketFields: { workType: 'research' }, containerRuns: () => fakeRuntime(reports, () => true, reported),
      gitResult: (args) => {
        if (args.includes('ls-remote')) return { code: 0, stdout: `${PUSHED}\trefs/heads/main` };
        return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
      },
      ...options,
    });
    assert.equal(reports.length, 1, name);
    assert.deepEqual([scheduledDeploys(h), h.guardedInputs.length], [[], 0], name);
    assert.doesNotMatch(reports[0]?.job.prompt ?? '', /"code": "deploy_pending"/, name);
  }
});

test('BULLPEN-657: a full jonas does not stop a beckwith dispatch', async (t) => {
  const { queued } = await dispatch(t, { ticketFields: { workType: 'research' } }, running(null));
  assert.equal(queued.length, 1);
});

test('BULLPEN-657: a run on beckwith takes no local run slot', async (t) => {
  const { h } = await dispatch(t, { beckwithProjects: undefined }, running('beckwith'));
  assert.equal(h.spawns.length, 1);
});

test('BULLPEN-657: usage pacing still keeps a run off beckwith', async (t) => {
  const usage = recordingPacer({ allow: false, reason: 'weekly_reserve', band: 'daytime', retryAt: undefined });
  const queued: Queued[] = [];
  const h = makeHarness({
    overpourDeploy: { kind: 'none' }, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER, now: NOW, beckwithProjects: ['overpour'],
    containerRuns: () => fakeRuntime(queued), ticketFields: { workType: 'research' },
    pacer: () => usage.pacer,
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual([guard.ok, queued.length, usage.admitted.length], [false, 0, 2]);
});

test('BULLPEN-661: a guarded run held on beckwith does not keep a local run from starting', async (t) => {
  const queued: Queued[] = [];
  let finished = false;
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: COMMITTED_RESULT, overpourDeploy: { kind: 'none' }, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER, now: NOW,
    beckwithProjects: ['overpour'], containerRuns: () => fakeRuntime(queued, () => finished), ticketFields: { workType: 'planned' }, runLimits: { daytime: 2, sprint: 2 },
    gitResult: (args) => (args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined),
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
  const remote = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const local = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, ...QUEUE_DISPATCH });
  finished = true;
  await Promise.all([h.sup.whenIdle(remote.runId ?? ''), h.sup.whenIdle(local.ok ? local.runId ?? '' : '')]);
  assert.deepEqual([queued.length, remote.ok, local.ok ? '' : local.reason], [1, true, '']);
});
