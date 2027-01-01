import { HELD_PROJECT_REASON } from '../dispatch-authority.js';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { AgentRunReport } from '../clients/workbench.js';
import { insertAgentRun, recordAgentRunLost, saveAgentRecords, startAgentRun } from '../store/agent-runs.js';
import { createServer } from 'node:http';
import { createAgentIntake } from './reporter/intake.js';
import type { RemoteRuntime } from './reporter/remote-attempt.js';
import type { Job } from './reporter/contract.js';
import { createGitRunner } from './git.js';
import { SNAPSHOT_MAX_FILE_BYTES, SNAPSHOT_MAX_FILES } from './worktree.js';
import { readRunFact } from './run-facts.js';
import type { DispatchRequest } from './supervisor.js';
import { listRecentRuns } from '../store/runs.js';
import { TICKET_ID, QUEUE_DISPATCH, CLAIM_TOKEN, DONE_RESULT, makeHarness, dispatchAndWait, writes, waitFor, rawDiff, DOCS_BASE, DOCS_HEAD, PR_URL, PR_DONE_RESULT, MAIN_BEFORE, mainListing, prHarness, patches, CHECKED, COMMITTED_RESULT, deniedHarness, dispatchRunning, PROPOSAL } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';

const LAUNCHER_TOKEN = 'launcher-token-for-supervisor';

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;

const WORK_BASE = 'd'.repeat(40);

interface Grant {
  runId: string;
  runToken: string;
}

interface Containers {
  runtime: (db: DatabaseSync, redactor: Redactor) => RemoteRuntime;
  take(): Promise<{ runId: string; job: Job; send: (records: object[]) => Promise<void> }>;
  close(): void;
}

function containers(timing: { queueWaitMs?: number; stopConfirmMs?: number } = {}): Containers {
  let handle: Parameters<typeof createServer>[1];
  const server = createServer((request, response) => handle?.(request, response));
  const listening = new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  const post = async (path: string, token: string, body: object): Promise<Record<string, unknown>> => {
    const url = `http://127.0.0.1:${await listening}/agent${path}`;
    const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ contractVersion: 1, ...body }) });
    assert.equal(response.status, 200, path);
    return (await response.json()) as Record<string, unknown>;
  };
  return {
    runtime: (db, redactor) => {
      const intake = createAgentIntake({ db, redactor, launcherTokens: new Map([['jonas', LAUNCHER_TOKEN]]), now: () => new Date('2026-12-01T12:00:00Z') });
      handle = (request, response) => intake.handle(request, response);
      return { intake, now: () => Date.now(), pollMs: 5, queueWaitMs: timing.queueWaitMs ?? 60_000, stopConfirmMs: timing.stopConfirmMs ?? 60_000 };
    },
    take: async () => {
      let grant: Grant | null = null;
      while (grant === null) {
        grant = (await post('/claim', LAUNCHER_TOKEN, { launcherId: 'jonas', activeRunIds: [], releasedImage: IMAGE_ID }))['run'] as Grant | null;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const { runId } = grant;
      const started = await post(`/runs/${runId}/start`, grant.runToken, {});
      const send = async (records: object[]): Promise<void> => void (await post(`/runs/${runId}/records`, String(started['runToken']), { runId, records }));
      return { runId, job: started['job'] as Job, send };
    },
    close: () => server.close(),
  };
}

function containerHarness(agents: Containers, options: FakeOptions = {}): Harness {
  const gitResult = (args: string[]): { code: number; stdout: string } | undefined => {
    if (args.includes('merge-base')) return { code: 0, stdout: WORK_BASE };
    return args.includes('rev-list') ? { code: 0, stdout: '0' } : undefined;
  };
  return makeHarness({ containerProjects: ['overpour'], containerRuns: agents.runtime, overpourDeploy: { kind: 'none' }, liveCoordExec: true, gitResult, ...options });
}

async function dispatchInContainer(h: Harness, autonomous = true): Promise<string> {
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous });
  assert.equal(guard.ok, true);
  return guard.runId ?? '';
}

const refusals = (h: Harness): unknown[] => h.events().filter((event) => event.kind === 'refused').map((event) => (event.payload as { reason?: unknown }).reason);

test('BULLPEN-527: a container run takes the notes and checkout, and its result, notes and commits are read back', async (t) => {
  const agents = containers();
  t.after(() => agents.close());
  const h = containerHarness(agents);
  const shared = join(h.dataDir, 'memory', 'shared');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'kept.md'), 'kept');
  writeFileSync(join(shared, 'edited.md'), 'old');
  const runId = await dispatchInContainer(h);
  const agent = await agents.take();
  assert.equal(agent.job.workspace?.baseRef, WORK_BASE);
  assert.deepEqual(agent.job.workspace.notes?.map((note) => note.name).sort(), ['edited.md', 'kept.md']);
  writeFileSync(join(shared, 'kept.md'), 'changed by another run');
  const notes = [{ area: 'shared', name: 'kept.md', text: 'kept' }, { area: 'shared', name: 'edited.md', text: 'new' }];
  const files = { result: JSON.stringify(DONE_RESULT), notes, bundle: Buffer.from('commits').toString('base64') };
  await agent.send([{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }]);
  await h.sup.whenIdle(runId);
  assert.equal(h.runRow(runId)?.['outcome'], 'done');
  assert.equal(h.spawns.length, 0);
  assert.equal(readFileSync(join(shared, 'edited.md'), 'utf8'), 'new');
  assert.equal(readFileSync(join(shared, 'kept.md'), 'utf8'), 'changed by another run');
  assert.ok(h.gitCalls.some((call) => call.args.includes('fetch') && call.args.at(-1) === 'refs/heads/bullpen/work'));
  assert.ok(h.gitCalls.some((call) => call.args.includes('reset') && call.args.at(-1) === 'FETCH_HEAD'));
});

test('BULLPEN-527: a stopped container that never confirms blocks the ticket with no check, release or retry', async (t) => {
  const agents = containers({ stopConfirmMs: 30 });
  t.after(() => agents.close());
  const h = containerHarness(agents);
  const runId = await dispatchInContainer(h);
  await agents.take();
  await h.sup.stop(runId, 'no longer wanted');
  const blocker = h.wbCalls.filter((call) => call.method === 'updateTicket').at(-1);
  assert.match(JSON.stringify(blocker), /docker rm --force bullpen-agent-/);
  assert.equal(h.wbCalls.some((call) => call.method === 'release'), false);
  assert.equal(h.liveChecks.length, 0);
  assert.equal(h.db.prepare("SELECT 1 FROM run_facts WHERE run_id = ? AND name = 'finishingBegun'").get(runId), undefined);
  const again = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: false });
  assert.deepEqual([again.ok, refusals(h).at(-1)], [false, 'container_unconfirmed']);
});

test('BULLPEN-527: a run no container started is requeued and automatic redispatch backs off', async (t) => {
  const agents = containers({ queueWaitMs: 20 });
  t.after(() => agents.close());
  const h = containerHarness(agents);
  const runId = await dispatchInContainer(h);
  await h.sup.whenIdle(runId);
  assert.equal(h.runRow(runId)?.['outcome'], 'requeued');
  const again = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual([again.ok, refusals(h).at(-1)], [false, 'container_backoff']);
});

test('BULLPEN-527: a project that is not set to use containers still runs locally', async (t) => {
  const agents = containers();
  t.after(() => agents.close());
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, containerRuns: agents.runtime });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['outcome'], 'done');
  assert.equal(h.spawns.length, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()?.['n'], 0);
});

test('BULLPEN-527: after a restart the ticket is released only once the old container has ended', async (t) => {
  const h = makeHarness({});
  t.after(() => h.sup.stopBackgroundChecks());
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN);
  insertAgentRun(h.db, 'agent-old', '', new Date(0));
  startAgentRun(h.db, 'agent-old', 'hash');
  h.db.prepare("INSERT INTO run_attempts (run_id, attempt, model, started_at, agent_run_id) VALUES ('old-run', 1, 'm', '2026-11-30T00:00:00Z', 'agent-old')").run();
  await h.sup.reconcileOnStartup();
  assert.equal(h.wbCalls.some((call) => call.method === 'release'), false);
  recordAgentRunLost(h.db, 'agent-old', 'gone');
  await waitFor(() => h.wbCalls.some((call) => call.method === 'release'));
});

function crashPoint(): { reached: Promise<void>; halt: () => Promise<void> } {
  let arrive = (): void => undefined;
  let crashed = false;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const halt = async (): Promise<void> => {
    if (crashed) return;
    crashed = true;
    arrive();
    await new Promise<void>(() => undefined);
  };
  return { reached, halt };
}

async function crashAndRestart(h: Harness, reached: Promise<void>): Promise<string> {
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true });
  await reached;
  for (let restarts = 0; restarts < 2; restarts += 1) {
    const next = h.restart();
    await next.reconcileOnStartup();
    await next.stopBackgroundChecks();
  }
  return guard.runId ?? '';
}

const ticketStatuses = (h: Harness): unknown[] => patches(h).map((patch) => patch['status']);

const eventCount = (h: Harness, kind: string): number => h.events().filter((event) => event.kind === kind).length;

const PUSH_CRASHES = [
  { step: 'before the push began', hook: 'onGuardedPush', main: MAIN_BEFORE, pushes: 2, ticket: 'done' },
  { step: 'with the push not landed', hook: 'onPushStarted', main: MAIN_BEFORE, pushes: 2, ticket: 'done' },
  { step: 'after the push landed', hook: 'onPushStarted', main: CHECKED, pushes: 1, ticket: 'done' },
  { step: 'with main moved and the push unconfirmed', hook: 'onPushStarted', main: '9'.repeat(40), pushes: 1, ticket: 'blocked' },
] as const;

for (const point of PUSH_CRASHES) {
  test(`BULLPEN-526: a restart ${point.step} ${point.ticket === 'done' ? 'delivers exactly once' : 'never pushes again'}`, async () => {
    const crash = crashPoint();
    const h = deniedHarness({
      [point.hook]: crash.halt,
      gitResult: (args) => {
        if (args[0] === 'ls-remote') return { code: 0, stdout: `${point.main}\trefs/heads/main\n` };
        return args.includes(`${CHECKED}..${point.main}`) ? { code: 128, stdout: '' } : undefined;
      },
    });
    const runId = await crashAndRestart(h, crash.reached);
    assert.equal(h.guardedInputs.length, point.pushes);
    assert.deepEqual(ticketStatuses(h), [point.ticket]);
    assert.equal(h.runRow(runId)?.['status'], point.ticket);
    assert.equal(eventCount(h, 'run_end'), 1);
  });
}

const FINISH_CRASHES = [
  { step: 'during the live check', hook: 'onLiveCheck', checks: 2 },
  { step: 'before the ticket write', hook: 'beforeUpdate', checks: 1 },
  { step: 'after the ticket write', hook: 'afterUpdate', checks: 1 },
] as const;

for (const point of FINISH_CRASHES) {
  test(`BULLPEN-526: a restart ${point.step} delivers exactly once`, async () => {
    const crash = crashPoint();
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, [point.hook]: crash.halt });
    const runId = await crashAndRestart(h, crash.reached);
    const landed = point.hook === 'beforeUpdate' ? 2 : 1;
    assert.deepEqual(ticketStatuses(h), Array(landed).fill('done'));
    assert.equal(h.liveChecks.length, point.checks);
    assert.equal(h.runRow(runId)?.['status'], 'done');
    assert.equal(eventCount(h, 'done'), 1);
    assert.equal(eventCount(h, 'run_end'), 1);
  });
}

const PULL_CRASHES = [
  { step: 'before the ticket waits on the pull request', hook: 'beforeUpdate', writes: 2 },
  { step: 'before the pull request watch is saved', hook: 'onComment', writes: 1 },
] as const;

for (const point of PULL_CRASHES) {
  test(`BULLPEN-526: a restart ${point.step} keeps exactly one watch`, async () => {
    const crash = crashPoint();
    const runReports: AgentRunReport[] = [];
    const h = prHarness({ [point.hook]: crash.halt, runReports });
    const runId = await crashAndRestart(h, crash.reached);
    assert.deepEqual(ticketStatuses(h), Array(point.writes).fill('blocked'));
    assert.equal(h.db.prepare('SELECT COUNT(*) AS watches FROM pr_watches WHERE run_id = ?').get(runId)?.['watches'], 1);
    assert.equal(h.runRow(runId)?.['status'], 'review');
    assert.equal(eventCount(h, 'run_end'), 1);
    assert.deepEqual(runReports.map((report) => [report.runKey, report.outcome]), [[runId, 'succeeded']], 'BULLPEN-382: reported once');
  });
}

const landed = (args: string[]): { code: number; stdout: string } | undefined => args[0] === 'ls-remote' ? { code: 0, stdout: `${CHECKED}\trefs/heads/main\n` } : undefined;

async function crashThen(h: Harness, reached: Promise<void>, between: () => void): Promise<string> {
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true });
  await reached;
  between();
  const next = h.restart();
  await next.reconcileOnStartup();
  await next.stopBackgroundChecks();
  return guard.runId ?? '';
}

const MAIN_PUSHED = '2'.repeat(40);

interface InterruptedRun {
  h: Harness;
  runId: string;
}

async function interruptedAfterMainMoved(options: FakeOptions, spoil?: string): Promise<InterruptedRun> {
  const remote = { main: MAIN_BEFORE };
  const h = prHarness({
    delayMs: 5_000,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${remote.main}\trefs/heads/main\n` };
      return args.includes('log') ? { code: 0, stdout: rawDiff(['src/app.ts']) } : undefined;
    },
    ...options,
  });
  const runId = await dispatchRunning(h);
  await h.sup.stop(runId, 'shutdown');
  remote.main = MAIN_PUSHED;
  if (spoil !== undefined) h.db.exec(spoil);
  const next = h.restart();
  await next.reconcileOnStartup();
  await next.stopBackgroundChecks();
  return { h, runId };
}

const BEING_STOPPED = `INSERT INTO run_state (run_id, termination) SELECT id, '{"kind":"stopped","reason":"late"}' FROM runs WHERE true ON CONFLICT(run_id) DO UPDATE SET termination = excluded.termination`;

const DOCS_RUN: Partial<FakeOptions> = { overpourDelivery: 'push', overpourKind: 'docs' };

test('BULLPEN-718: a run interrupted after main moved is checked against its first saved baseline when it is recovered, and blocked naming the push', async () => {
  const cases: Array<[string, FakeOptions, string | undefined, RegExp, string]> = [
    ['a direct push', { directMainCommits: [MAIN_PUSHED] }, undefined, new RegExp(`main moved during the run through 1 commit\\(s\\) not merged from a pull request: ${MAIN_PUSHED}`), 'pr_main_pushed'],
    ['a direct push by a run that was being stopped', { directMainCommits: [MAIN_PUSHED] }, BEING_STOPPED, new RegExp(`not merged from a pull request: ${MAIN_PUSHED}`), 'pr_main_pushed'],
    ['a docs run that was being stopped and a non-doc change', DOCS_RUN, BEING_STOPPED, /paths that are not documentation during the run \(src\/app\.ts\)/, 'docs_violation'],
    ['GitHub cannot say how main moved', { directMainCommits: new Error('GitHub HTTP 502') }, undefined, /could not check that each commit came from a merged pull request/, 'pr_main_pushed'],
    ['the baseline is unreadable', {}, "UPDATE run_facts SET value = '{' WHERE name = 'prBefore'", /the saved prBefore cannot be read, so a push to main during the run cannot be ruled out/, 'pr_main_pushed'],
    ['the baseline was never saved', {}, "DELETE FROM run_facts WHERE name = 'prBefore'", /prBefore was not saved, so a push to main during the run cannot be ruled out/, 'pr_main_pushed'],
    ['a docs run and a non-doc change', DOCS_RUN, undefined, /paths that are not documentation during the run \(src\/app\.ts\)/, 'docs_violation'],
    ['a docs run and an unreadable baseline', DOCS_RUN, "UPDATE run_facts SET value = '{' WHERE name = 'docsRefsBefore'", /could not check that only documentation changed on main: the saved docsRefsBefore cannot be read/, ''],
  ];
  for (const [label, options, spoil, reason, stage] of cases) {
    const { h, runId } = await interruptedAfterMainMoved(options, spoil);
    assert.deepEqual(ticketStatuses(h), ['blocked'], label);
    assert.match(blockerWrites(h), reason, label);
    assert.equal(h.runRow(runId)?.['status'], 'blocked', label);
    assert.equal(h.wbCalls.some((call) => call.method === 'release'), false, label);
    assert.equal(eventCount(h, 'run_end'), 1, label);
    if (stage !== '') assert.ok(h.events().some((event) => event.kind === 'warn' && event.payload['stage'] === stage), label);
  }
});

test('BULLPEN-718: an interrupted run is still handed back when main moved only through merged pull requests, or before any attempt began', async () => {
  const neverBegan = "DELETE FROM run_facts WHERE name = 'prBefore'; DELETE FROM run_attempts";
  for (const [label, spoil] of [['merged pull requests', undefined], ['no attempt began', neverBegan]] as const) {
    const { h, runId } = await interruptedAfterMainMoved({ directMainCommits: [] }, spoil);
    assert.deepEqual(writes(h.wbCalls).map((call) => call.method), ['release'], label);
    assert.equal(h.runRow(runId)?.['status'], 'interrupted', label);
  }
});

test('BULLPEN-718: a docs run keeps its note of an earlier outside change when it is recovered', async () => {
  const { h } = await interruptedAfterMainMoved(DOCS_RUN, `UPDATE run_facts SET value = '"earlier outside change"' WHERE name = 'docsGap'`);
  assert.match(blockerWrites(h), /src\/app\.ts.*earlier outside change/);
});

test('BULLPEN-718: a run that already has a saved main baseline is checked against that one, not a newer one', async () => {
  const h = prHarness({ gitResult: mainListing([MAIN_PUSHED]), directMainCommits: [MAIN_PUSHED] });
  h.db.exec(`CREATE TRIGGER earlier_baseline AFTER INSERT ON runs BEGIN INSERT INTO run_facts (run_id, name, value) VALUES (NEW.id, 'prBefore', '"${MAIN_BEFORE}"'); END`);
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.match(blockerWrites(h), new RegExp(`not merged from a pull request: ${MAIN_PUSHED}`));
  assert.deepEqual(readRunFact(h.db, runId, 'prBefore'), { known: true, value: MAIN_BEFORE });
});

test('BULLPEN-718: a restarted pull request run whose container is never confirmed ended is blocked for both the container and the push', async (t) => {
  const agents = containers({ stopConfirmMs: 30 });
  t.after(() => agents.close());
  const h = prHarness({ containerRuns: agents.runtime, gitResult: mainListing([MAIN_PUSHED]), directMainCommits: [MAIN_PUSHED] });
  insertRestartedDelivery(h);
  h.db.prepare("UPDATE run_facts SET name = 'prBefore', value = ? WHERE run_id = 'old-run'").run(JSON.stringify(MAIN_BEFORE));
  await h.sup.reconcileOnStartup();
  await waitFor(() => writes(h.wbCalls).length > 0);
  await h.sup.stopBackgroundChecks();
  assert.match(blockerWrites(h), new RegExp(`not merged from a pull request: ${MAIN_PUSHED}.*docker rm --force bullpen-agent-agent-old`));
});

test('BULLPEN-526: a ticket requeued to Ready after a push is blocked, not redelivered', async () => {
  const crash = crashPoint();
  const h = deniedHarness({ onPushStarted: crash.halt, gitResult: landed });
  await crashThen(h, crash.reached, () => h.ticketStates.set(TICKET_ID, { status: 'ready', blocker: undefined }));
  assert.equal(h.ticketStates.get(TICKET_ID)?.status, 'blocked');
});

test('BULLPEN-526: a restarted guarded run does not close done with its proposal unfiled', async () => {
  const crash = crashPoint();
  const h = deniedHarness({ result: { ...COMMITTED_RESULT, proposal: { path: 'docs/x.md', title: 'X' } }, onPushStarted: crash.halt, gitResult: landed });
  await crashThen(h, crash.reached, () => undefined);
  assert.ok(h.ticketStates.get(TICKET_ID)?.status !== 'done' || h.wbCalls.some((c) => c.method === 'createDocument'));
});

test('BULLPEN-526: a restarted run does not close done with its proposal unfiled', async () => {
  const crash = crashPoint();
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, proposal: { path: 'docs/x.md', title: 'X' } }, duringProposal: crash.halt });
  await crashThen(h, crash.reached, () => undefined);
  assert.ok(h.ticketStates.get(TICKET_ID)?.status !== 'done' || h.wbCalls.some((c) => c.method === 'createDocument'));
});

test('BULLPEN-782: a restarted run whose proposal is overtaken does not ask for the document to be filed by hand', async () => {
  const crash = crashPoint();
  const proposal = { path: 'docs/x.md', title: 'X', overtaken: 'other work removed the limit' };
  const h = deniedHarness({ result: { ...COMMITTED_RESULT, proposal }, onPushStarted: crash.halt, gitResult: landed });
  await crashThen(h, crash.reached, () => undefined);
  assert.equal(h.ticketStates.get(TICKET_ID)?.status, 'done');
  assert.ok(h.wbCalls.every((c) => c.method !== 'createDocument'));
});

test('BULLPEN-526: a restart keeps the watch of a pull request URL with a trailing slash', async () => {
  const crash = crashPoint();
  const h = prHarness({ result: { ...PR_DONE_RESULT, evidence: { ...PR_DONE_RESULT.evidence, url: `${PR_URL}/` } }, onComment: crash.halt });
  await crashThen(h, crash.reached, () => undefined);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1);
});

test('BULLPEN-526: a done write is recognised when Bullpen added the commit to the evidence', async () => {
  const crash = crashPoint();
  const h = deniedHarness({ result: { ...COMMITTED_RESULT, evidence: { release_id: CHECKED, health: 'x' } }, afterUpdate: crash.halt, gitResult: landed });
  const id = await crashThen(h, crash.reached, () => undefined);
  assert.equal(h.runRow(id)?.['status'], 'done');
});

test('BULLPEN-526: a restart with an unreadable delivery record blocks instead of releasing the run', async () => {
  const h = makeHarness({});
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN);
  h.db.prepare("INSERT INTO run_facts (run_id, name, value) VALUES ('old-run', 'finishingBegun', '{')").run();
  await h.sup.reconcileOnStartup();
  assert.deepEqual(writes(h.wbCalls).map((call) => (call.args[2] as Record<string, unknown> | undefined)?.['status']), ['blocked']);
});

function insertRestartedDelivery(h: Harness): void {
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN);
  h.db.prepare("INSERT INTO run_facts (run_id, name, value) VALUES ('old-run', 'finishingBegun', ?)").run(JSON.stringify({ kind: 'blocked', reason: 'saved outcome' }));
  insertAgentRun(h.db, 'agent-old', '', new Date(0));
  startAgentRun(h.db, 'agent-old', 'hash');
  h.db.prepare("INSERT INTO run_attempts (run_id, attempt, model, started_at, agent_run_id) VALUES ('old-run', 1, 'm', '2026-11-30T00:00:00Z', 'agent-old')").run();
}

const blockerWrites = (h: Harness): string => JSON.stringify(writes(h.wbCalls));

test('BULLPEN-527: a saved delivery does not release a ticket whose container is still unconfirmed', async (t) => {
  const agents = containers({ stopConfirmMs: 30 });
  t.after(() => agents.close());
  const h = containerHarness(agents);
  insertRestartedDelivery(h);
  await h.sup.reconcileOnStartup();
  await waitFor(() => writes(h.wbCalls).length > 0);
  await h.sup.stopBackgroundChecks();
  assert.match(blockerWrites(h), /docker rm --force bullpen-agent-agent-old/);
  assert.doesNotMatch(blockerWrites(h), /saved outcome/);
});

test('BULLPEN-527: a saved delivery is finished once the old container is confirmed ended', async (t) => {
  const h = makeHarness({});
  t.after(() => h.sup.stopBackgroundChecks());
  insertRestartedDelivery(h);
  await h.sup.reconcileOnStartup();
  assert.equal(writes(h.wbCalls).length, 0);
  recordAgentRunLost(h.db, 'agent-old', 'gone');
  await waitFor(() => writes(h.wbCalls).length > 0);
  assert.match(blockerWrites(h), /saved outcome/);
});

interface RestartedWork {
  h: Harness;
  bundle: string;
  commit: string;
  git: (args: string[], cwd?: string) => Promise<string>;
  exit: (files: object) => void;
}

async function restartedWork(t: TestContext): Promise<RestartedWork> {
  const agents = containers();
  const runner = createGitRunner();
  const h = makeHarness({ git: runner, liveCoordExec: true, containerRuns: agents.runtime });
  t.after(async () => {
    await h.sup.stopBackgroundChecks();
    agents.close();
  });
  const repo = join(h.dataDir, 'repos', 'overpour');
  const workDir = join(h.dataDir, 'repos', 'overpour--POUR-3');
  const worktree = join(workDir, 'overpour');
  const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = async (args: string[], cwd = repo): Promise<string> => {
    const { code, stdout, stderr } = await runner(args, cwd, identity);
    assert.equal(code, 0, `git ${args.join(' ')}: ${stderr}`);
    return stdout.trim();
  };
  mkdirSync(repo, { recursive: true });
  await git(['init', '--quiet', '--initial-branch=main']);
  await git(['commit', '--quiet', '--allow-empty', '-m', 'base']);
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const container = join(h.dataDir, 'container');
  await git(['clone', '--quiet', repo, container]);
  await git(['checkout', '--quiet', '-b', 'bullpen/work'], container);
  writeFileSync(join(container, 'work.txt'), 'work');
  await git(['add', '-A'], container);
  await git(['commit', '--quiet', '-m', 'the work of the container'], container);
  const commit = await git(['rev-parse', 'HEAD'], container);
  await git(['bundle', 'create', '--quiet', 'work.bundle', 'main..bullpen/work'], container);
  const bundle = readFileSync(join(container, 'work.bundle')).toString('base64');
  await git(['worktree', 'add', '--quiet', '-B', 'bullpen/POUR-3', worktree, 'origin/main']);
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, worktree, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN, workDir);
  insertAgentRun(h.db, 'agent-old', '', new Date(0));
  startAgentRun(h.db, 'agent-old', 'hash');
  h.db.prepare("INSERT INTO run_attempts (run_id, attempt, model, started_at, agent_run_id) VALUES ('old-run', 1, 'm', '2026-11-30T00:00:00Z', 'agent-old')").run();
  const exit = (files: object): void => {
    const records = [{ seq: 1, json: JSON.stringify({ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }) }];
    saveAgentRecords(h.db, 'agent-old', { records, ackedThrough: 1, exited: true, receivedAt: new Date(0) });
  };
  return { h, bundle, commit, git, exit };
}

for (const exitArrives of ['before', 'after'] as const) {
  test(`BULLPEN-653: the commits of a container that ended ${exitArrives} the restart are kept on the saved branch`, async (t) => {
    const { h, bundle, commit, git, exit } = await restartedWork(t);
    if (exitArrives === 'before') exit({ bundle });
    await h.sup.reconcileOnStartup();
    if (exitArrives === 'after') exit({ bundle });
    await waitFor(() => writes(h.wbCalls).length > 0);
    await h.sup.stopBackgroundChecks();
    assert.equal(await git(['rev-parse', 'bullpen-saved/POUR-3-old-run']), commit);
    assert.deepEqual(writes(h.wbCalls).map((call) => call.method), ['release']);
  });
}

const STOPPING: FakeOptions = { fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 3_000, ignoreSigterm: true, killGraceMs: 10_000 };

const ENDED_BEFORE_RESTART: Array<[string, (h: Harness, runId: string) => Promise<void> | undefined, unknown[], RegExp]> = [
  ['a stop', (h, runId) => h.sup.stop(runId, 'Kevin said so'), [['updateTicket'], 'blocked', 'stopped'], /Run stopped: Kevin said so/],
  ['a self-check block', (h, runId) => void h.sup.endForHealing(runId, 'no progress', false), [['updateTicket'], 'blocked', 'blocked'], /no progress/],
  ['a self-check requeue', (h, runId) => void h.sup.endForHealing(runId, 'no progress', true), [['release'], undefined, 'interrupted'], /restart/],
  ['nothing', () => undefined, [['release'], undefined, 'interrupted'], /restart/],
];

test('BULLPEN-670: a restart blocks the ticket of a run being stopped or blocked, and releases any other to Ready', async () => {
  await Promise.all(ENDED_BEFORE_RESTART.map(async ([name, end, expected, reason]) => {
    const h = makeHarness(STOPPING);
    const runId = await dispatchRunning(h);
    await waitFor(() => h.events().some((event) => event.kind === 'tool_use'));
    const ending = end(h, runId);
    await h.restart().reconcileOnStartup();
    const afterRestart = writes(h.wbCalls);
    const reached = [afterRestart.map((call) => call.method), h.ticketStates.get(TICKET_ID)?.status, h.runRow(runId)?.['status']];
    assert.equal(h.sup.activeRuns().length, 1, `${name}: the run had not ended when Bullpen restarted`);
    await (ending ?? h.sup.whenIdle(runId));
    assert.deepEqual(reached, expected, name);
    assert.match(JSON.stringify(afterRestart), reason, name);
  }));
});

function saveStop(h: Harness, termination: string): void {
  h.db.prepare("INSERT INTO run_state (run_id, termination) VALUES ('old-run', ?)").run(termination);
}

test('BULLPEN-670: a saved ending that cannot be read blocks the ticket instead of releasing it', async () => {
  for (const termination of ['{', '{"kind":"stopped"}']) {
    const h = makeHarness({});
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN);
    saveStop(h, termination);
    await h.sup.reconcileOnStartup();
    assert.deepEqual(patches(h).map((patch) => patch['status']), ['blocked'], termination);
  }
});

test('BULLPEN-670: a container run stopped or blocked before the restart stays blocked, and the commits it left are kept', async (t) => {
  const stop = { kind: 'stopped', reason: 'Kevin said so' };
  const selfCheck = { kind: 'healing_blocked', reason: 'no progress' };
  const refused = { unsavedCommits: 'the new commits hold a secret' };
  const cases: Array<[object, 'nothing' | 'commits' | 'refused commits', RegExp]> = [
    [stop, 'nothing', /Run stopped: Kevin said so/],
    [stop, 'commits', /Run stopped: Kevin said so/],
    [stop, 'refused commits', /Run stopped: Kevin said so\..*hold a secret/],
    [selfCheck, 'nothing', /no progress/],
    [selfCheck, 'commits', /no progress/],
    [selfCheck, 'refused commits', /no progress\..*hold a secret/],
  ];
  for (const [ending, leaves, reason] of cases) {
    const name = `${JSON.stringify(ending)} leaving ${leaves}`;
    const { h, bundle, commit, git, exit } = await restartedWork(t);
    saveStop(h, JSON.stringify(ending));
    exit({ nothing: {}, commits: { bundle }, 'refused commits': refused }[leaves]);
    await h.sup.reconcileOnStartup();
    assert.deepEqual([writes(h.wbCalls).map((call) => call.method), h.ticketStates.get('POUR-3')?.status], [['updateTicket'], 'blocked'], name);
    assert.match(blockerWrites(h), reason, name);
    if (leaves === 'commits') assert.equal(await git(['rev-parse', 'bullpen-saved/POUR-3-old-run']), commit, name);
  }
});

test('BULLPEN-704: a run whose container ends after startup recovery asks for ready work once it is handed back, and not when Bullpen stops first', async () => {
  for (const [containerEnds, expected] of [[true, ['interrupted']], [false, []]] as const) {
    const holder: { h?: Harness } = {};
    const seen: unknown[] = [];
    const h = makeHarness({ onLateRecovery: () => seen.push(holder.h?.runRow('old-run')?.['outcome']) });
    holder.h = h;
    insertRestartedDelivery(h);
    h.db.prepare("DELETE FROM run_facts WHERE run_id = 'old-run'").run();
    await h.sup.reconcileOnStartup();
    assert.deepEqual(seen, [], 'nothing is asked while the container may still run');
    if (containerEnds) {
      recordAgentRunLost(h.db, 'agent-old', 'gone');
      await waitFor(() => seen.length > 0);
    } else h.sup.close();
    await h.sup.stopBackgroundChecks();
    assert.deepEqual(seen, expected, `container ends: ${containerEnds}`);
  }
});

test('BULLPEN-653: after a restart, container commits that cannot be applied block the ticket instead of releasing it', async (t) => {
  const cases: Array<[string, object, RegExp]> = [
    ['refused commits', { unsavedCommits: 'the new commits hold a secret, so they were not saved' }, /hold a secret/],
    ['a broken bundle', { bundle: Buffer.from('broken').toString('base64') }, /git .*failed/],
  ];
  for (const [name, files, expected] of cases) {
    const { h, exit } = await restartedWork(t);
    exit(files);
    await h.sup.reconcileOnStartup();
    assert.equal(h.wbCalls.some((call) => call.method === 'release'), false, name);
    assert.match(blockerWrites(h), /commits could not be saved/, name);
    assert.match(blockerWrites(h), expected, name);
  }
});

test('BULLPEN-661: after a restart, commits from a beckwith run are not put in a checkout, and its ticket is blocked', async (t) => {
  const { h, bundle, git, exit } = await restartedWork(t);
  h.db.prepare("UPDATE runs SET launcher_target = 'beckwith', server = 'beckwith', bullpen_pushes = 1 WHERE id = 'old-run'").run();
  exit({ bundle });
  await h.sup.reconcileOnStartup();
  assert.equal(await git(['branch', '--list', 'bullpen-saved/*']), '');
  assert.equal(h.wbCalls.some((call) => call.method === 'release'), false);
  assert.match(blockerWrites(h), /commits from beckwith are only in the saved output of agent run agent-old/);
  assert.deepEqual(listRecentRuns(h.db, { limit: 5 }).map((run) => [run.runId, run.server]), [['old-run', 'beckwith']], 'BULLPEN-725: the server is kept across a restart');
});

for (const [heartbeatError, status, message] of [[0, 'blocked', /^heartbeat failed/], [409, 'lost_claim', /^Workbench lease lost while waiting/]] as const) {
  test(`BULLPEN-622: a restart whose heartbeat fails with ${heartbeatError} still settles once the container is confirmed gone`, async (t) => {
    const h = makeHarness({ heartbeatError });
    t.after(() => h.sup.stopBackgroundChecks());
    insertRestartedDelivery(h);
    await h.sup.reconcileOnStartup();
    await waitFor(() => h.events().some((event) => event.kind === 'error' && message.test(String(event.payload['message']))));
    assert.equal(h.runRow('old-run')?.['status'], 'running');
    recordAgentRunLost(h.db, 'agent-old', 'gone');
    await waitFor(() => h.runRow('old-run')?.['status'] !== 'running');
    assert.equal(h.runRow('old-run')?.['status'], status);
    assert.equal(writes(h.wbCalls).length, status === 'blocked' ? 1 : 0);
  });
}

test('BULLPEN-527: a run whose commits were refused is blocked, never closed as done', async (t) => {
  const agents = containers();
  t.after(() => agents.close());
  const h = containerHarness(agents);
  const runId = await dispatchInContainer(h);
  const agent = await agents.take();
  const files = { result: JSON.stringify(DONE_RESULT), unsavedCommits: 'the new commits hold a secret, so they were not saved' };
  await agent.send([{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }]);
  await h.sup.whenIdle(runId);
  assert.equal(h.runRow(runId)?.['outcome'], 'blocked');
  assert.equal(h.liveChecks.length, 0);
  assert.match(blockerWrites(h), /commits could not be saved.*hold a secret/);
});

test('BULLPEN-527: a held container run is still checked for pushes to main and non-doc changes', async (t) => {
  const moved = (args: string[], listings: { count: number }): { code: number; stdout: string } | undefined => {
    if (args.includes('merge-base')) return { code: 0, stdout: WORK_BASE };
    if (args.includes('rev-list')) return { code: 0, stdout: '0' };
    if (args.includes('log')) return { code: 0, stdout: rawDiff(['src/app.ts']) };
    if (args[0] !== 'ls-remote') return undefined;
    listings.count += 1;
    return { code: 0, stdout: `${listings.count === 1 ? DOCS_BASE : DOCS_HEAD}\trefs/heads/main\n` };
  };
  const cases = [
    ['docs', { overpourKind: 'docs' }, /src\/app\.ts/],
    ['pull request', { overpourDelivery: 'pr' }, /PR mode: main moved/],
  ] as const;
  for (const [name, options, expected] of cases) {
    const agents = containers();
    t.after(() => agents.close());
    const listings = { count: 0 };
    const h = containerHarness(agents, { ...options, gitResult: (args) => moved(args, listings) });
    const runId = await dispatchInContainer(h);
    const agent = await agents.take();
    const files = { result: JSON.stringify(DONE_RESULT), unsavedCommits: 'the new commits hold a secret, so they were not saved' };
    await agent.send([{ seq: 1, kind: 'exit', code: 0, stderrTail: '', files }]);
    await h.sup.whenIdle(runId);
    assert.equal(h.runRow(runId)?.['outcome'], 'blocked', name);
    assert.match(blockerWrites(h), expected, name);
    assert.match(blockerWrites(h), /commits could not be saved/, name);
  }
});

test('nothing in open volleyball starts on any dispatch path, found by Workbench id or by repository, labels or not', async () => {
  const byId: Partial<FakeOptions> = { overpourWorkbenchProject: 'openvball', ticketFields: { projectId: 'openvball', createdBy: 'human', createdByAuthenticated: true } };
  const cases: Array<[string, Partial<FakeOptions>, Partial<DispatchRequest>]> = [
    ['automatic', byId, {}],
    ['Kevin typed start at P0 with a usage override', byId, { autonomous: false, priority: 0, usageOverride: true }],
    ['a release-looking label', { ...byId, ticketLabels: ['bullpen-ok'] }, { autonomous: false }],
    ['the repository under another Workbench id', { overpourRepo: 'git@github.com:kev/Open-Volleyball-Analysis.git' }, { autonomous: false }],
  ];
  for (const [name, options, request] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ...options });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, ...request });
    assert.deepEqual(guard, { ok: false, reason: 'held_project' }, name);
    assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], name);
    assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['detail'], HELD_PROJECT_REASON, name);
  }
});

test('BULLPEN-708: a stop accepted before the push still prevents it when Bullpen restarts before the run ends', async () => {
  const crash = crashPoint();
  const h: Harness = deniedHarness({
    onGuardedPush: () => {
      void h.sup.stop(h.sup.activeRuns()[0]?.runId ?? '', 'Kevin said so');
      return crash.halt();
    },
    gitResult: mainListing([MAIN_BEFORE]),
  });
  const runId = await crashAndRestart(h, crash.reached);
  assert.equal(h.guardedInputs.length, 1, 'the restart pushes nothing');
  assert.deepEqual([ticketStatuses(h), h.runRow(runId)?.['status']], [['blocked'], 'stopped']);
});

test('BULLPEN-688: startup does not wait for the review of a resumed beckwith push', async () => {
  const crash = crashPoint();
  let calls = 0;
  let endReview = (): void => undefined;
  const review = new Promise<void>((resolve) => { endReview = resolve; });
  const h = deniedHarness({
    onGuardedPush: () => { calls += 1; return calls === 1 ? crash.halt() : review; },
    gitResult: (args) => (args[0] === 'ls-remote' ? { code: 0, stdout: `${MAIN_BEFORE}\trefs/heads/main\n` } : undefined),
  });
  await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true });
  await crash.reached;
  h.db.prepare('UPDATE runs SET bullpen_pushes = 1').run();
  const next = h.restart();
  await next.reconcileOnStartup();
  endReview();
  await next.stopBackgroundChecks();
  assert.equal(calls, 2);
});

const TOO_BIG = SNAPSHOT_MAX_FILE_BYTES + 1;
const REFUSED_LEFTOVERS: Array<[string, Record<string, string>, RegExp]> = [
  ['a new file with a secret-looking name', { 'src/auth/token.ts': 'export const parse = 1;\n' }, /src\/auth\/token\.ts looks like a secret/],
  ['a file over the size limit', { 'dump.bin': 'x'.repeat(TOO_BIG) }, /dump\.bin is \d+ bytes/],
  ['too many files', Object.fromEntries(Array.from({ length: SNAPSHOT_MAX_FILES + 1 }, (_, index) => [`out/${index}.txt`, 'x'])), /501 uncommitted files/],
  ['too much in total', Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`part-${index}.bin`, 'x'.repeat(SNAPSHOT_MAX_FILE_BYTES)])), /files total \d+ bytes/],
];

test('BULLPEN-744: a ticket starts again after a run left files that may not be saved; they stay on disk, its commits on a branch, and it is said once', async () => {
  for (const [name, files, why] of REFUSED_LEFTOVERS) {
    const real = createGitRunner();
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, liveCoordExec: true, git: async (args, cwd, env) => (args[0] === 'fetch' ? { code: 0, stdout: '', stderr: '' } : real(args, cwd, env)) });
    const repos = join(h.dataDir, 'repos');
    const repo = join(repos, 'overpour');
    const workDir = join(repos, `overpour--${TICKET_ID}`);
    const worktree = join(workDir, 'overpour');
    const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    const git = async (args: string[], cwd: string): Promise<string> => {
      const { code, stdout, stderr } = await real(args, cwd, identity);
      assert.equal(code, 0, `git ${args.join(' ')}: ${stderr}`);
      return stdout.trim();
    };
    for (const dir of [repo, join(repos, 'jonas-config')]) {
      mkdirSync(dir, { recursive: true });
      await git(['init', '--quiet', '--initial-branch=main'], dir);
      await git(['commit', '--quiet', '--allow-empty', '-m', 'base'], dir);
      await git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], dir);
    }
    await git(['worktree', 'add', '--quiet', '-B', `bullpen/${TICKET_ID}`, worktree, 'origin/main'], repo);
    await git(['commit', '--quiet', '--allow-empty', '-m', 'unpushed'], worktree);
    const unpushed = await git(['rev-parse', 'HEAD'], worktree);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), content);
    }
    const runId = await dispatchAndWait(h);
    assert.deepEqual([h.spawns.length, h.runRow(runId)?.['status']], [1, 'done'], name);
    const kept = `${workDir}.kept-${runId}`;
    for (const [path, content] of Object.entries(files)) assert.ok(readFileSync(join(kept, 'overpour', path), 'utf8') === content, `${name}: ${path} is still on disk`);
    assert.equal(existsSync(join(kept, 'overpour', '.git')), false, `${name}: git run in the kept folder cannot reach the new run's worktree`);
    assert.equal(await git(['rev-parse', `bullpen-saved/${TICKET_ID}-${runId}`], repo), unpushed, name);
    const said = h.events().filter((event) => event.kind === 'warn' && JSON.stringify(event.payload).includes(workDir));
    assert.deepEqual(said.map(({ payload }) => [payload['stage'], payload['keptAt'], payload['head'], payload['branches']]), [['work_dir_set_aside', kept, unpushed, [`bullpen-saved/${TICKET_ID}-${runId}`]]], name);
    assert.match(String(said[0]?.payload['message']), why);
    await dispatchAndWait(h);
    assert.deepEqual([h.spawns.length, h.events().filter((event) => event.payload['stage'] === 'work_dir_set_aside').length, existsSync(kept)], [2, 1, true], `${name}: the start after that says nothing and leaves the folder`);
    assert.deepEqual(h.sup.leftoverWorkDirs(), [], `${name}: no cleanup touches the folder`);
  }
});

test('BULLPEN-772: a restart after a document failed to file leaves the ticket blocked on that document, never done', async () => {
  const done = { kind: 'done', result: { ...DONE_RESULT, proposal: PROPOSAL } };
  const cases: [string, Record<string, unknown>[], string, RegExp][] = [
    ['failed', [{ status: 'failed', path: PROPOSAL.path, message: 'HTTP 503' }], 'blocked', /was not filed for review.*file the document.*could not file docs\/specs\/idea\.md in Workbench: HTTP 503/s],
    ['filed', [{ status: 'filed', path: PROPOSAL.path }], 'done', /^$/],
    ['already filed', [{ status: 'already_filed', path: PROPOSAL.path }], 'done', /^$/],
    ['never tried', [], 'blocked', /restarted before it filed docs\/specs\/idea\.md/],
  ];
  for (const [name, proposals, status, reason] of cases) {
    const h = makeHarness({});
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES ('old-run', 'overpour', 'POUR-3', 0, 'running', ?, '2026-11-30T00:00:00Z')").run(CLAIM_TOKEN);
    h.db.prepare("INSERT INTO run_facts (run_id, name, value) VALUES ('old-run', 'finishingBegun', ?)").run(JSON.stringify(done));
    h.db.prepare("INSERT INTO run_facts (run_id, name, value) VALUES ('old-run', 'deliveredDecision', ?)").run(JSON.stringify(done));
    for (const payload of proposals) appendEvent(h.db, new Redactor(), { actor: 'supervisor', kind: 'proposal', project: 'overpour', ticket: TICKET_ID, payload: { runId: 'old-run', ...payload } });
    await h.sup.reconcileOnStartup();
    await h.sup.stopBackgroundChecks();
    const patch = patches(h).at(-1);
    assert.equal(patch?.['status'], status, name);
    assert.match(String((patch?.['blocker'] as Record<string, unknown> | null)?.['reason'] ?? ''), reason, name);
    assert.equal(h.runRow('old-run')?.['status'], status, name);
  }
});
