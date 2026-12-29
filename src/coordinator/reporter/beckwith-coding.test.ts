import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ProjectDeploy } from '../../config.js';
import { writeLiveOverride } from '../../store/live-overrides.js';
import { listRecentRuns } from '../../store/runs.js';
import {
  COMMITTED_RESULT, COORD_USER, GUARDED_USER, lastBlocker, makeHarness, patches, QUEUE_DISPATCH, recordingPacer, SELF_DEPLOY_PROJECT_DEPLOY, TICKET_ID,
} from '../supervisor-harness.test.js';
import type { FakeOptions, Harness } from '../supervisor-harness.test.js';
import type { Job } from './contract.js';
import type { RemoteRuntime } from './remote-attempt.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const RETURNED = 'commits made on beckwith';

interface Queued {
  job: Job;
  target: string | undefined;
  takesCommits: boolean | undefined;
}

function fakeRuntime(queued: Queued[], finished: () => boolean = () => true): RemoteRuntime {
  const files = { result: JSON.stringify(COMMITTED_RESULT), bundle: Buffer.from(RETURNED).toString('base64') };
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

test('BULLPEN-661: coding goes to beckwith only where Bullpen pushing deploys nothing', async (t) => {
  const keg: ProjectDeploy = { kind: 'keg', kegService: 'overpour', deployCommand: ['d'] };
  const cases: Array<[string, Partial<FakeOptions>, boolean]> = [
    ['no deploy', {}, true],
    ['pull request on a push deploy', { overpourDeploy: { kind: 'push' }, overpourDelivery: 'pr' }, true],
    ['push deploy', { overpourDeploy: { kind: 'push' } }, false],
    ['keg', { overpourDeploy: keg }, false],
    ['no guarded user', { guardedCoordUser: undefined }, false],
  ];
  for (const [name, options, goes] of cases) {
    const { queued } = await dispatch(t, options);
    assert.equal(queued.length, goes ? 1 : 0, name);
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
