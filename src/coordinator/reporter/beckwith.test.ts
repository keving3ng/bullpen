import assert from 'node:assert/strict';
import { saveAttemptAgentRun } from '../../store/run-state.js';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { DEFAULT_LIVE_OVERRIDE_DEPS, handleLiveOverrideCommand } from '../../live-override-command.js';
import { Redactor } from '../../store/redact.js';
import { writeLiveOverride } from '../../store/live-overrides.js';
import { Pacer } from '../../usage/pacer.js';
import { insertAgentRun, recordAgentRunLost, saveAgentRunTarget } from '../../store/agent-runs.js';
import { BECKWITH_SECRETS, DONE_RESULT, makeHarness, QUEUE_DISPATCH, SECRETS, TICKET_ID } from '../supervisor-harness.test.js';
import type { FakeOptions, Harness } from '../supervisor-harness.test.js';
import { containerRefusal } from './container-hold.js';
import type { Job } from './contract.js';
import type { RemoteRuntime } from './remote-attempt.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const WORK_BASE = '3'.repeat(40);

interface Queued {
  job: Job;
  target: string | undefined;
}

function fakeRuntime(queued: Queued[], polledAgoMs: number | undefined): RemoteRuntime {
  const exit = { seq: 1, kind: 'exit' as const, code: 0, stderrTail: '', files: { result: JSON.stringify(DONE_RESULT) } };
  return {
    intake: {
      queueRun: (_runId, _image, job, target) => { queued.push({ job, target }); },
      stopRun: () => undefined,
      readRun: (runId, afterSeq = 0) => ({ runId, imageDigest: '', launcherId: 'beckwith', state: 'confirmed', started: true, ackedThrough: 1, lostReason: undefined, records: afterSeq < 1 ? [exit] : [] }),
      readyPollAt: () => (polledAgoMs === undefined ? undefined : NOW.getTime() - polledAgoMs),
    },
    now: () => Date.now(),
    pollMs: 5,
    queueWaitMs: 60_000,
    stopConfirmMs: 60_000,
  };
}

interface Scenario {
  sprint?: boolean;
  polledAgoMs?: number | undefined;
  workType?: string;
  options?: Partial<FakeOptions>;
  prepare?: (h: Harness) => void;
}

function gitResult(args: string[]): { code: number; stdout: string } | undefined {
  if (args.includes('merge-base')) return { code: 0, stdout: WORK_BASE };
  return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
}

async function dispatchResearch(t: TestContext, scenario: Scenario = {}): Promise<{ queued: Queued[]; local: number; h: Harness; runId: string }> {
  const queued: Queued[] = [];
  const polledAgoMs = 'polledAgoMs' in scenario ? scenario.polledAgoMs : 1_000;
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'none' }, liveCoordExec: true, gitResult, now: NOW,
    beckwithProjects: ['overpour'], containerRuns: () => fakeRuntime(queued, polledAgoMs), ticketFields: { workType: scenario.workType ?? 'research' },
    ...scenario.options,
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: scenario.sprint === false ? 0 : 1, setBy: 'test', setAt: NOW });
  scenario.prepare?.(h);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  return { queued, local: h.spawns.length, h, runId: guard.runId ?? '' };
}

function busy(count: number): (h: Harness) => void {
  return (h) => {
    for (let index = 0; index < count; index += 1) {
      insertAgentRun(h.db, `busy-${index}`, '', NOW);
      saveAgentRunTarget(h.db, `busy-${index}`, 'beckwith');
    }
  };
}

function typed(h: Harness, command: string): void {
  handleLiveOverrideCommand(h.db, new Redactor(), command, DEFAULT_LIVE_OVERRIDE_DEPS);
}

test('BULLPEN-657: a research or proposal ticket in sprint goes to beckwith with its two secrets and nothing else', async (t) => {
  for (const workType of ['research', 'proposal']) {
    const { queued, local } = await dispatchResearch(t, { workType, prepare: busy(3) });
    assert.equal(local, 0, workType);
    assert.deepEqual(queued.map((run) => run.target), ['beckwith'], workType);
    const [{ job } = { job: undefined }] = queued;
    assert.deepEqual(job?.secretEnv, { CLAUDE_CODE_OAUTH_TOKEN: BECKWITH_SECRETS['claude-oauth-token-beckwith'], GITHUB_TOKEN: BECKWITH_SECRETS['github-token-beckwith'] }, workType);
    assert.deepEqual(Object.keys(job?.env ?? {}).filter((name) => name.startsWith('KEG_')), [], workType);
    const sent = JSON.stringify(job);
    for (const [name, value] of Object.entries(SECRETS)) assert.ok(!sent.includes(value), name);
  }
});

test('BULLPEN-832: /beckwith always lets beckwith take a run with sprint mode off, and /beckwith sprint ends that', async (t) => {
  const cases: Array<[string[], number[]]> = [
    [['/beckwith always'], [1, 0]],
    [['/beckwith always', '/beckwith sprint'], [0, 1]],
  ];
  for (const [commands, placed] of cases) {
    const { queued, local } = await dispatchResearch(t, { sprint: false, prepare: (h) => { for (const command of commands) typed(h, command); } });
    assert.deepEqual([queued.length, local], placed, commands.join(', '));
  }
});

test('BULLPEN-657: a run that does not qualify for beckwith runs where it runs today', async (t) => {
  const cases: Array<[string, Scenario]> = [
    ['sprint off', { sprint: false }],
    ['never polled', { polledAgoMs: undefined }],
    ['quiet for over a minute', { polledAgoMs: 60_001 }],
    ['coding ticket', { workType: 'planned' }],
    ['unlisted project', { options: { beckwithProjects: ['other'] } }],
    ['nothing listed', { options: { beckwithProjects: undefined } }],
    ['four already there', { prepare: busy(4) }],
    ['BULLPEN-828: at the limit /runlimit beckwith set', { prepare: (h) => { busy(2)(h); typed(h, '/runlimit beckwith 2'); } }],
    ['no beckwith claude secret', { options: { missingSecrets: ['claude-oauth-token-beckwith'] } }],
    ['no beckwith github secret', { options: { missingSecrets: ['github-token-beckwith'] } }],
    ['beckwith cannot start containers', { prepare: (h) => { busy(1)(h); recordAgentRunLost(h.db, 'busy-0', 'no container started'); } }],
  ];
  for (const [name, scenario] of cases) {
    const { queued, local } = await dispatchResearch(t, scenario);
    assert.deepEqual([queued.length, local], [0, 1], name);
  }
});

test('BULLPEN-832: with usage unknown, a run already on beckwith keeps the next one off it', async (t) => {
  const queued: Queued[] = [];
  let finished = false;
  const base = fakeRuntime(queued, 1_000);
  const runtime: RemoteRuntime = { ...base, intake: { ...base.intake, readRun: (runId, afterSeq) => {
    const run = base.intake.readRun(runId, afterSeq);
    return finished || run === undefined ? run : { ...run, records: [] };
  } } };
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'none' }, liveCoordExec: true, gitResult, now: NOW,
    beckwithProjects: ['overpour'], containerRuns: () => runtime, ticketFields: { workType: 'research' },
    pacer: (db) => new Pacer({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => NOW, probe: undefined }),
  });
  t.after(() => h.sup.stopBackgroundChecks());
  writeLiveOverride(h.db, 'sprint', { value: 1, setBy: 'test', setAt: NOW });
  const runIds: string[] = [];
  for (const ticket of [TICKET_ID, 'POUR-8']) {
    const guard = await h.sup.dispatch({ project: 'overpour', ticket, directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(guard.ok, true, ticket);
    runIds.push(guard.runId ?? '');
  }
  finished = true;
  for (const runId of runIds) await h.sup.whenIdle(runId);
  assert.deepEqual([queued.length, h.spawns.length], [1, 1]);
});

test('BULLPEN-656: a ticket with an unconfirmed container is refused for beckwith too', async (t) => {
  const { queued, h, runId } = await dispatchResearch(t);
  insertAgentRun(h.db, 'stuck', '', NOW);
  h.db.prepare("UPDATE agent_runs SET token_hash = 'x', exited = 0 WHERE id = 'stuck'").run();
  saveAttemptAgentRun(h.db, runId, 1, 'stuck');
  const again = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual([again.ok ? '' : again.reason, queued.length], ['container_unconfirmed', 1]);
});

test('BULLPEN-657: a beckwith run that never started does not back off containers on jonas', async (t) => {
  const h = makeHarness({});
  t.after(() => h.sup.stopBackgroundChecks());
  busy(1)(h);
  recordAgentRunLost(h.db, 'busy-0', 'no container started');
  assert.equal(containerRefusal(h.db, { ticket: TICKET_ID, autonomous: true, usesContainers: true, now: NOW }), undefined);
});
