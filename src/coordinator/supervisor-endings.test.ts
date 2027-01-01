import { PROTOTYPE_BUDGET_REASON } from '../prototypes/budget.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearLiveOverride, writeLiveOverride } from '../store/live-overrides.js';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { recordGithubAuthAccepted, recordGithubAuthFailure } from './credential-pause.js';
import { MISSING_CHECK_NOTE } from './check-loop.js';
import { createDirective } from '../directives.js';
import type { AgentRunReport, WorkbenchTicket } from '../clients/workbench.js';
import { recordOutsideApproval } from '../triage/approval.js';
import { linuxOnly } from '../linux-only.js';
import type { PacerDecision } from '../usage/pacer.js';
import { recordReadings } from '../usage/readings.js';
import { KegError } from '../clients/keg.js';
import { Supervisor } from './supervisor.js';
import { readRunFact } from './run-facts.js';
import type { Rebuilt } from './run-rebuild.js';
import type { PushDeployDone, SupervisorDeps } from './supervisor.js';
import type { LiveCheckOutcome } from './live-check.js';
import { placeHold } from '../holds.js';
import { makeTicket, TICKET_ID, QUEUE_DISPATCH, CLAIM_TOKEN, SECRETS, DONE_RESULT, blockerIn, kills, PROTOTYPE_USER, makeHarness, dispatchAndWait, writes, COORD_USER, waitFor, recordingPacer, PAUSED, API_CREDIT_ONLY, insertOverflowCost, MINT_PATH, DEACTIVATE_DURING_MINT, selfDeployView, succeededView, recordFor, SELF_DEPLOY_OPTIONS, selfHarness, PROTECTED_RUN, rawDiff, finalTicketWrite, PR_URL, PR_DONE_RESULT, pullView, MAIN_BEFORE, mainListing, prHarness, patches, COMMITTED_RESULT, CHECKED, deniedHarness, lastBlocker, dispatchRunning, HAIKU_BLOCKED, PROPOSAL, BLOCKED_RESULT, STUCK_RESULT, CHEAPER, fixtureRecords, savedUpTo, saveRecords, rebuildSaved, asSaved } from './supervisor-harness.test.js';
import type { FakeOptions, SpawnRecord, Harness, RecordedRun } from './supervisor-harness.test.js';
import { applyModelSettings } from '../model-roles.js';

test('BULLPEN-430: a run whose command is not known to be safe is stopped only for that very command', async () => {
  const command = { text: './ship.sh npm run build', tooLong: false };
  const h = makeHarness({ delayMs: 5_000, echo: command.text });
  const runId = await dispatchRunning(h);
  await waitFor(() => h.sup.releaseStopCandidates()[0]?.notKnownSafe.some((running) => running.text === command.text) === true);
  assert.equal(h.sup.stopForRelease(runId, []), false);
  assert.equal(h.sup.stopForRelease(runId, [{ text: './setup.sh', tooLong: false }]), false);
  assert.equal(h.sup.stopForRelease(runId, [command]), true);
  await h.sup.whenIdle(runId);
  assert.equal(h.runRow(runId)?.['outcome'], 'stopped_for_release');
});

test('BULLPEN-430: a run whose finished work Bullpen is still delivering is not stopped, and its ticket is done', async () => {
  const stops: boolean[] = [];
  const h: Harness = makeHarness({
    fixture: 'stream-read-done.jsonl', result: DONE_RESULT,
    onLiveCheck: () => { stops.push(h.sup.stopForRelease(h.sup.activeRuns()[0]?.runId ?? '', [])); },
  });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(stops, [false]);
  assert.equal(h.runRow(runId)?.['outcome'], 'done');
});

test('BULLPEN-430: a run stopped just before its coordinator starts does not run on', async () => {
  const h: Harness = makeHarness({ delayMs: 600_000, onDispatchAudit: () => { h.sup.stopForRelease(h.sup.activeRuns()[0]?.runId ?? '', []); } });
  const began = Date.now();
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['outcome'], 'stopped_for_release');
  assert.ok(Date.now() - began < 60_000, 'the coordinator was ended at once');
});

test('BULLPEN-73: leftover work dirs are those of configured projects that no run uses; cleanup removes them', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const repos = join(h.dataDir, 'repos');
  mkdirSync(join(repos, 'overpour--POUR-3'), { recursive: true });
  mkdirSync(join(repos, 'overpour--POUR-4'), { recursive: true });
  mkdirSync(join(repos, 'overpour'), { recursive: true });
  mkdirSync(join(repos, 'unknown--X-1'), { recursive: true });
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, worktree, started_at) VALUES ('r-await', 'overpour', 'POUR-4', 0, 'awaiting_deploy', ?, '2026-12-01T00:00:00Z')").run(join(repos, 'overpour--POUR-4'));
  assert.deepEqual(h.sup.leftoverWorkDirs(), [{ project: 'overpour', ticket: 'POUR-3', workDir: join(repos, 'overpour--POUR-3') }]);
  const removed = await h.sup.cleanupLeftoverWorkDirs();
  assert.deepEqual(removed, [join(repos, 'overpour--POUR-3')]);
  assert.ok(h.execCalls.some((call) => call.includes(join(repos, 'overpour--POUR-3'))), 'removed as coord');
  assert.ok(existsSync(join(repos, 'overpour--POUR-4')), 'an awaiting run keeps its worktree');
  assert.ok(existsSync(join(repos, 'overpour')), 'the clone is never touched');
});

test('BULLPEN-212: a cleanup limited to some work dirs leaves the other leftovers', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const dirOf = (ticket: string): string => join(h.dataDir, 'repos', `overpour--${ticket}`);
  for (const ticket of ['POUR-3', 'POUR-4']) mkdirSync(dirOf(ticket), { recursive: true });
  assert.deepEqual(await h.sup.cleanupLeftoverWorkDirs(new Set([dirOf('POUR-4')])), [dirOf('POUR-4')]);
  assert.deepEqual(h.sup.leftoverWorkDirs().map((leftover) => leftover.ticket), ['POUR-3']);
});

test('BULLPEN-212: branches in use are those of active runs, as checked out now, and of runs waiting on a deploy', async () => {
  let inUse: ReturnType<Supervisor['branchesInUse']> | undefined;
  const h: Harness = makeHarness({
    fixture: 'stream-read-done.jsonl', result: DONE_RESULT,
    gitResult: (args) => (args[0] === 'symbolic-ref' ? { code: 0, stdout: 'feature/x\n' } : undefined),
    onLiveCheck: () => {
      mkdirSync(join(h.dataDir, 'repos', `overpour--${TICKET_ID}`, 'overpour'), { recursive: true });
      h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES ('r-await', 'overpour', 'POUR-4', 0, 'awaiting_deploy', '2026-12-01T00:00:00Z')").run();
      inUse = h.sup.branchesInUse();
    },
  });
  await dispatchAndWait(h);
  const used = (await inUse) ?? [];
  assert.ok(used.some((run) => run.ticket === TICKET_ID && run.branch === 'feature/x'));
  assert.ok(used.some((run) => run.ticket === 'POUR-4'));
  assert.deepEqual((await h.sup.branchesInUse()).map((run) => run.ticket), ['POUR-4'], 'an ended run holds nothing');
});

test('BULLPEN-73: while a leftover work dir is being removed, a dispatch of its ticket is refused (repo_busy), so a fresh run is never cleaned up', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  let reached = false;
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT,
    onGit: async (args) => {
      if (gated && args[0] === 'rev-parse') {
        reached = true;
        await gate;
      }
    },
  });
  const workDir = join(h.dataDir, 'repos', `overpour--${TICKET_ID}`);
  mkdirSync(join(h.dataDir, 'repos', 'overpour'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  gated = true;
  const cleaning = h.sup.cleanupLeftoverWorkDirs();
  await waitFor(() => reached);
  const refused = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(refused, { ok: false, reason: 'repo_busy' });
  assert.equal(h.spawns.length, 0);
  gated = false;
  release();
  assert.deepEqual(await cleaning, [workDir]);
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1, 'the next dispatch starts it');
});

test('BULLPEN-73: a ticket whose work dir is still there (kept unsaved work) fails setup and is blocked naming it, healing on or off', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult: (args) => (args[0] === 'rev-list' ? { code: 128, stdout: '' } : undefined) });
  const workDir = join(h.dataDir, 'repos', `overpour--${TICKET_ID}`);
  mkdirSync(join(workDir, 'overpour', '.git'), { recursive: true });
  mkdirSync(join(h.dataDir, 'repos', 'overpour'), { recursive: true });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 0, 'no coordinator ran in it');
  const patch = h.wbCalls.find((call) => call.method === 'updateTicket')?.args[2] as Record<string, unknown> | undefined;
  assert.equal(patch?.['status'], 'blocked');
  assert.match(String((patch?.['blocker'] as Record<string, unknown> | undefined)?.['reason']), /work dir .* of an earlier run is still there .*save or remove it, then move the ticket back to Ready/);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.ok(existsSync(join(workDir, 'overpour')), 'its unsaved work could not be saved again, so it is still kept');
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'ls-files'), false, 'BULLPEN-699: a folder an earlier run kept is not stripped');
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'worktree' && call.args[1] === 'add'), false, 'the branch was never reset');
});

test('BULLPEN-73: a leftover work dir whose work can be saved now is saved and removed at setup, and the run goes on', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const workDir = join(h.dataDir, 'repos', `overpour--${TICKET_ID}`);
  mkdirSync(join(workDir, 'overpour', '.git'), { recursive: true });
  mkdirSync(join(h.dataDir, 'repos', 'overpour'), { recursive: true });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.runRow(runId)?.['status'], 'done');
});

const OPUS = 'claude-opus-5-6';

const modelArg = (spawn: SpawnRecord | undefined): string | undefined => spawn?.args[(spawn?.args.indexOf('--model') ?? -2) + 1];

test('BULLPEN-71: a blocked Haiku run is retried once on Opus in the same worktree, and the run records both models and the summed reported cost', async () => {
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', ticketFields: { implementationModel: 'haiku' }, results: [HAIKU_BLOCKED, DONE_RESULT] });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.spawns.map(modelArg), ['haiku', OPUS]);
  assert.equal(h.spawns[1]?.cwd, h.spawns[0]?.cwd);
  const retryPrompt = h.spawns[1]?.args[1] ?? '';
  assert.ok(retryPrompt.includes('## Bullpen retried this run on Opus') && retryPrompt.includes('tests fail and I cannot see why'), retryPrompt);
  const row = h.runRow(runId);
  assert.deepEqual([row?.['status'], row?.['model'], row?.['retry_model'], row?.['cost_usd']], ['done', 'haiku', OPUS, 5]);
  assert.equal(row?.['cost_complete'], 1, 'BULLPEN-96: every attempt reported');
  assert.deepEqual(h.events().find((e) => e.kind === 'model_retry')?.payload, { runId, from: 'haiku', to: OPUS, reason: 'tests fail and I cannot see why' });
});

for (const cheaper of ['haiku', 'sonnet']) test(`BULLPEN-307, BULLPEN-450: a ${cheaper} run that edits a visual file is stopped and reruns on Opus; model_choice records the switch`, async () => {
  const h = makeHarness({ fixture: 'stream-visual-edit.jsonl', ticketFields: { implementationModel: cheaper }, results: [DONE_RESULT, DONE_RESULT], delayMs: [600_000, 0] });
  const [started, runId] = [Date.now(), await dispatchAndWait(h)];
  assert.deepEqual([h.spawns.map(modelArg), Date.now() - started < 60_000], [[cheaper, OPUS], true], 'BULLPEN-311: the first attempt (which would run 600 s) was cut short; the Opus rerun ends at once');
  assert.ok((h.spawns[0]?.args[1] ?? '').includes('## Visual changes need the frontier model'), 'the cheaper model is told visual changes are not its to make');
  assert.equal((h.spawns[1]?.args[1] ?? '').includes('## Visual changes need the frontier model'), false, 'Opus is not');
  assert.deepEqual(h.events().filter((e) => e.kind === 'model_choice').map((e) => e.payload), [
    { runId, model: cheaper, reason: 'ticket_model' },
    { runId, model: OPUS, reason: 'visual_midrun', from: cheaper, path: 'web/app.css' },
  ]);
  assert.deepEqual([h.runRow(runId)?.['status'], h.runRow(runId)?.['retry_model']], ['done', OPUS]);
});

test('BULLPEN-639: a visual ticket set to Sonnet runs and edits visual files on Sonnet, and model_choice carries the settings revision', async (t) => {
  applyModelSettings({ revision: 6, models: { ticket_visual: 'sonnet' } });
  t.after(() => applyModelSettings({ revision: 0, models: {} }));
  const h = makeHarness({ fixture: 'stream-visual-edit.jsonl', ticketFields: { complexity: 2 }, ticketLabels: ['ui'], claimLabels: ['ui'], result: DONE_RESULT });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.spawns.map(modelArg), ['claude-sonnet-5-6']);
  assert.equal((h.spawns[0]?.args[1] ?? '').includes('## Visual changes need the frontier model'), false);
  assert.deepEqual(h.events().filter((e) => e.kind === 'model_choice').map((e) => e.payload), [{ runId, model: 'claude-sonnet-5-6', reason: 'visual', complexity: 2, settingsRevision: 6 }]);
});

test('BULLPEN-450: a small ticket runs on Sonnet, and on Opus while the Sonnet usage window is near its limit', async () => {
  for (const [utilization, model, reason] of [[0.5, 'claude-sonnet-5-6', 'well_scoped'], [0.8, OPUS, 'sonnet_limit']] as const) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', ticketFields: { complexity: 2, acceptance: 'The log line has the count' }, result: DONE_RESULT });
    recordReadings(h.db, [{ window: 'seven_day_sonnet', utilization, resetsAt: undefined, status: 'allowed', observedAt: new Date().toISOString(), source: 'coordinator' }]);
    const runId = await dispatchAndWait(h);
    assert.deepEqual([h.spawns.map(modelArg), h.events().find((e) => e.kind === 'model_choice')?.payload], [[model], { runId, model, reason, complexity: 2 }]);
  }
});

test('BULLPEN-450: subagents on an Opus run cannot drop to Sonnet, and a ticket that once needed Opus stays there', async () => {
  const options = { fixture: 'stream-ok.jsonl', ticketFields: { complexity: 2, acceptance: 'The log line has the count' }, result: DONE_RESULT };
  const small = makeHarness(options);
  await dispatchAndWait(small);
  assert.equal(small.spawns[0]?.env['ANTHROPIC_DEFAULT_SONNET_MODEL'], undefined);
  const fields = { ...options.ticketFields, complexity: 8 };
  const h = makeHarness({ ...options, ticketFields: fields });
  await dispatchAndWait(h);
  assert.equal(h.spawns[0]?.env['ANTHROPIC_DEFAULT_SONNET_MODEL'], OPUS);
  assert.deepEqual(
    ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE'].map((name) => [small.spawns[0]?.env[name], h.spawns[0]?.env[name]]),
    [[undefined, OPUS], [undefined, '1']],
    'BULLPEN-454: a Haiku or full-id Sonnet subagent on an Opus run is forced to Opus',
  );
  h.db.prepare('UPDATE runs SET retry_model = ?').run(OPUS);
  Object.assign(fields, { complexity: 2 });
  const runId = await dispatchAndWait(h);
  assert.deepEqual([h.spawns.map(modelArg), h.runRow(runId)?.['model']], [[OPUS, OPUS], OPUS]);
});

test('BULLPEN-454: after Kevin approves a ticket, a changed complexity or model field cannot move it to a cheaper model', async () => {
  const acceptance = 'The log line has the count';
  const approved = (ticketFields: Partial<WorkbenchTicket>) => (h: Harness): void => {
    recordOutsideApproval(h.db, new Redactor(), { ...makeTicket(), ...ticketFields }, { via: 'tap', messageId: 1 });
  };
  const approvedWithoutModel = (h: Harness): void => {
    appendEvent(h.db, new Redactor(), { actor: 'kevin', kind: 'outside_approval', ticket: TICKET_ID, payload: {} });
  };
  const cases: [string, (h: Harness) => void, Partial<WorkbenchTicket>, string, string][] = [
    ['complexity lowered after approval', approved({ acceptance, complexity: 8 }), { acceptance, complexity: 2 }, OPUS, 'changed_since_approval'],
    ['Haiku asked for after approval', approved({ acceptance }), { acceptance, implementationModel: 'haiku' }, OPUS, 'changed_since_approval'],
    ['approval from before the model was recorded', approvedWithoutModel, { acceptance, complexity: 2 }, OPUS, 'changed_since_approval'],
    ['same small ticket as approved', approved({ acceptance, complexity: 2 }), { acceptance, complexity: 3 }, 'claude-sonnet-5-6', 'well_scoped'],
  ];
  for (const [name, approve, ticketFields, model, reason] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', ticketFields, result: DONE_RESULT });
    approve(h);
    await dispatchAndWait(h);
    assert.deepEqual([h.spawns.map(modelArg), h.events().find((e) => e.kind === 'model_choice')?.payload['reason']], [[model], reason], name);
  }
});

test('BULLPEN-71: no Opus retry for a run that started on Opus, a protected project, or a block that asks Kevin for input', async () => {
  const cases: [string, FakeOptions, boolean, string[]][] = [
    ['no ticket model: Opus, blocked, not retried', { ticketFields: {} }, true, [OPUS]],
    ['protected project: Opus even when the ticket asks for Haiku', { ...PROTECTED_RUN, ticketFields: { implementationModel: 'haiku', complexity: 1 } }, false, [OPUS]],
    ['Haiku blocked on user input: not retried', { ticketFields: { implementationModel: 'haiku' }, results: [{ ...HAIKU_BLOCKED, blocker_cause: 'user_input' }] }, true, ['haiku']],
    ['Haiku done: not retried', { ticketFields: { implementationModel: 'haiku' }, result: DONE_RESULT }, true, ['haiku']],
  ];
  for (const [name, options, autonomous, models] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: HAIKU_BLOCKED, ...options });
    const runId = await dispatchAndWait(h, autonomous);
    assert.deepEqual([h.spawns.map(modelArg), /complexity/i.test(h.spawns[0]?.args[1] ?? '')], [models, false], `${name} (BULLPEN-244: complexity steers neither model nor prompt)`);
    assert.deepEqual([h.runRow(runId)?.['model'], h.runRow(runId)?.['retry_model'], h.runRow(runId)?.['cost_usd']], [models[0], null, null], name);
    assert.equal(h.runRow(runId)?.['cost_complete'], 0, `BULLPEN-96: an attempt without a cost: ${name}`);
  }
});

const NEEDS_PICTURE_READER = linuxOnly('the picture reader checks the opened file through /proc/self/fd');

test('BULLPEN-263: crash, timeout, malformed and missing results record a diagnostic; a normal blocked result does not', async () => {
  const cases: [string, FakeOptions, string | undefined, boolean][] = [
    ['crash', { fixture: 'stream-error.jsonl', exit: 1 }, 'crash', false],
    ['timeout', { fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 10_000, maxRunMs: 2_000 }, 'timeout', true],
    ['malformed result', { fixture: 'stream-ok.jsonl', result: { status: 'finished', summary: 3 } }, 'malformed_result', true],
    ['no result', { fixture: 'stream-ok.jsonl' }, 'no_result', true],
    ['normal blocked', { fixture: 'stream-ok.jsonl', result: BLOCKED_RESULT }, undefined, true],
  ];
  for (const [name, options, kind, sawCommands] of cases) {
    const h = makeHarness(options);
    const runId = await dispatchAndWait(h);
    const diagnostics = h.events().filter((e) => e.kind === 'run_diagnostic');
    assert.equal(diagnostics.length, kind === undefined ? 0 : 1, name);
    assert.equal(patches(h).at(-1)?.['status'], 'blocked', name);
    assert.equal(h.runRow(runId)?.['status'], 'blocked', name);
    assert.equal(h.events().some((e) => e.kind === 'error' && e.payload['stage'] === 'run_diagnostic'), false, name);
    const payload = diagnostics[0]?.payload;
    if (kind === undefined || payload === undefined) continue;
    assert.deepEqual([payload['kind'], payload['runId'], payload['ticket']], [kind, runId, TICKET_ID], name);
    assert.match(String(payload['stage']), /^coordinator attempt \d+ on /, name);
    assert.equal(payload['reason'], (blockerIn(patches(h).at(-1) ?? {}) as Record<string, unknown> | undefined)?.['reason'], name);
    assert.deepEqual(payload['lastCommand'], sawCommands ? { known: true, value: 'Bash: npm run homelab:deploy' } : { known: false, why: "no tool call was seen in the run's output" }, name);
    assert.deepEqual(payload['costUsd'], { known: false, why: 'no attempt reported a cost' }, name);
    assert.ok(typeof payload['elapsedSeconds'] === 'number' && payload['elapsedSeconds'] >= 0, name);
    assert.equal((payload['recoverableWork'] as Record<string, unknown>)['known'], true, name);
  }
});

test('BULLPEN-85: a result naming a doc on main has Bullpen file it under its proposal identity, never the coordinator\'s', async () => {
  const cases: [string, () => Harness, string, RegExp][] = [
    ['done', () => makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, proposal: PROPOSAL } }), 'done', /filed docs\/specs\/idea\.md in Kevin's Workbench review queue \(document doc-1\)/],
    ['blocked, filing refused', () => makeHarness({ fixture: 'stream-ok.jsonl', result: { ...BLOCKED_RESULT, proposal: PROPOSAL }, proposalOutcome: new Error('docs/specs/idea.md is not a regular file on main') }), 'blocked', /could not file docs\/specs\/idea\.md in Workbench: .*not a regular file on main/],
    ['BULLPEN-299: published without review', () => makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, proposal: PROPOSAL }, proposalOutcome: { kind: 'filed', docId: 'doc-1', review: false, commit: 'f'.repeat(40), blob: 'b'.repeat(40), pictures: 0, pictureProblems: [] } }), 'done', /published docs\/specs\/idea\.md in Workbench without review, as it asks for no decision \(document doc-1\)/],
    ['guarded push first', () => deniedHarness({ result: { ...COMMITTED_RESULT, proposal: PROPOSAL } }), 'done', /filed docs\/specs\/idea\.md/],
    ['done, one picture missing', () => makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, proposal: PROPOSAL }, proposalOutcome: { kind: 'filed', docId: 'doc-1', review: true, commit: 'f'.repeat(40), blob: 'b'.repeat(40), pictures: 1, pictureProblems: ['`b.png` is missing.'] } }), 'done', /It shows 1 picture from the repo\.\\nPictures that could not be shown:\\n- `b\.png` is missing\./],
  ];
  for (const [name, harness, status, note] of cases) {
    const h = harness();
    await dispatchAndWait(h);
    assert.equal(h.proposalCalls.length, 1, name);
    const call = h.proposalCalls[0];
    assert.deepEqual([call?.request, call?.projectId, call?.ticketId, call?.repoUrl], [PROPOSAL, 'pour', TICKET_ID, 'https://github.com/keving3ng/overpour.git'], name);
    assert.ok(call?.authEnv['GITHUB_TOKEN'] !== undefined && call.authEnv['GITHUB_TOKEN'] !== '', name);
    assert.equal(call?.order, h.guardedInputs.length, `${name}: a guarded project's doc is read only after Bullpen pushed it`);
    const documents = h.wbCalls.filter((c) => c.method === 'createDocument');
    assert.deepEqual(documents.map((c) => c.agent), status === 'done' ? ['bullpen-proposals'] : [], name);
    assert.equal(patches(h).at(-1)?.['status'], status, name);
    assert.match(JSON.stringify(h.wbCalls.filter((c) => c.method !== 'createDocument')), note, name);
    assert.equal(h.events().filter((e) => e.kind === 'proposal').length, 1, name);
    assert.equal(typeof call?.attach, 'function', `${name}: BULLPEN-182: pictures are uploaded as Bullpen, not the coordinator`);
  }
  const plain = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(plain);
  assert.equal(plain.proposalCalls.length, 0, 'no proposal named: nothing filed');
});

test('BULLPEN-772: a document that fails to file leaves the ticket blocked on it, whichever way the run delivers', async () => {
  const failing: Partial<FakeOptions> = { fixture: 'stream-ok.jsonl', proposalOutcome: new Error('HTTP 503') };
  const named = { ...DONE_RESULT, proposal: PROPOSAL };
  const merged = pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) });
  const watching = selfDeployView('watching', { workbench_task_id: TICKET_ID });
  const notMet: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: not_met', cause: 'verification' };
  const release = { status: 'blocked', summary: 'Merged', evidence: { commit: CHECKED }, blocker_reason: 'merged', blocker_cause: 'release', proposal: PROPOSAL };
  const cases: [string, () => Harness, RegExp][] = [
    ['done', () => makeHarness({ ...failing, result: named }), /was not filed for review/],
    ['guarded push', () => deniedHarness({ ...failing, result: { ...COMMITTED_RESULT, proposal: PROPOSAL } }), /was not filed for review/],
    ['live check fails too', () => makeHarness({ ...failing, result: named, liveCheck: notMet }), /not_met/],
    ['pull request merged later', () => prHarness({ ...failing, result: { ...PR_DONE_RESULT, proposal: PROPOSAL }, pullViews: [pullView(), merged] }), /was not filed for review/],
    ['pull request already merged', () => prHarness({ ...failing, result: { ...PR_DONE_RESULT, proposal: PROPOSAL }, pullViews: [merged] }), /was not filed for review/],
    ['self-deploy finished later', () => selfHarness({ ...failing, result: named, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [watching, succeededView(TICKET_ID)] }), /was not filed for review/],
    ['merged, waits for a release', () => makeHarness({ ...failing, result: release }), /^merged/],
  ];
  for (const [name, harness, reason] of cases) {
    const h = harness();
    const runId = await dispatchAndWait(h);
    await h.sup.recheckPullRequests();
    await h.sup.recheckSelfDeploys();
    assert.equal(h.proposalCalls.length, 1, name);
    assert.equal(patches(h).at(-1)?.['status'], 'blocked', name);
    const blocker = lastBlocker(h);
    assert.match(String(blocker['reason']), reason, name);
    assert.match(String(blocker['reason']), /could not file docs\/specs\/idea\.md in Workbench: HTTP 503/, name);
    assert.deepEqual([blocker['cause'], blocker['resolution']], ['verification', { owner: 'agent', action: 'Leon reviews' }], `${name}: no release closes it`);
    assert.equal(h.runRow(runId)?.['status'], 'blocked', name);
    assert.equal(h.events().filter((e) => e.kind === 'done').length, 0, name);
  }
});

test('BULLPEN-782: a proposal its result calls overtaken files no document, and the ticket says why', async () => {
  const overtaken = { ...PROPOSAL, overtaken: 'other work already removed the limit' };
  const cases = [
    ['done', DONE_RESULT, {}],
    ['blocked', BLOCKED_RESULT, {}],
    ['blocked', BLOCKED_RESULT, { overpourPrototype: 'films', overpourDeploy: { kind: 'push' }, coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER }],
  ] as const;
  for (const [status, result, options] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...result, proposal: overtaken }, ...options });
    await dispatchAndWait(h);
    assert.equal(h.proposalCalls.length, 0, status);
    assert.deepEqual(h.wbCalls.filter((c) => c.method === 'createDocument' || c.method === 'submitDocument'), [], status);
    assert.equal(patches(h).at(-1)?.['status'], status);
    assert.match(JSON.stringify(h.wbCalls), /did not file docs\/specs\/idea\.md in Workbench, because the proposal is overtaken: other work already removed the limit/, status);
    assert.deepEqual(h.events().filter((e) => e.kind === 'proposal').map((e) => e.payload['status']), ['overtaken'], status);
  }
});

test('BULLPEN-182: a done result\'s before and after pictures are uploaded and shown in the ticket result; one that cannot be read is named', NEEDS_PICTURE_READER, async () => {
  const png = Buffer.from('\x89PNG\r\n\x1a\nbefore', 'latin1');
  const pictures = [{ path: 'before.png', caption: 'Before, phone' }, { path: 'after.png', caption: 'After, phone' }];
  const cases: [string, Record<string, Uint8Array>, number, RegExp][] = [
    ['both shown', { 'before.png': png, 'after.png': png }, 2, /Pictures:\\n\\n!\[Before, phone\]\(artifact:ART-1\)\\n\\n!\[After, phone\]\(artifact:ART-2\)/],
    ['one missing', { 'before.png': png }, 0, /Pictures that could not be shown:\\n- the pictures could not be read: \\"after\.png\\" could not be read/],
    ['not a picture', { 'before.png': png, 'after.png': Buffer.from('<svg/>') }, 0, /\\"after\.png\\" is not a PNG or JPEG/],
  ];
  for (const [name, worktreeFiles, uploads, shown] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, pictures }, worktreeFiles });
    await dispatchAndWait(h);
    assert.deepEqual(h.artifactUploads.map((u) => [u.agent, u.projectId, u.taskId, u.mimeType]), Array(uploads).fill(['bullpen-proposals', 'pour', undefined, 'image/png']), name);
    const done = patches(h).at(-1);
    assert.equal(done?.['status'], 'done', name);
    assert.match(JSON.stringify(done?.['result']), shown, name);
  }
});

test('BULLPEN-273: a picture that will not upload is named without its secret, the others still show, and all of it comes before the ticket closes', NEEDS_PICTURE_READER, async () => {
  const secret = SECRETS['github-token'] ?? '';
  const png = Buffer.from('\x89PNG\r\n\x1a\nbefore', 'latin1');
  const jpeg = Buffer.from('\xff\xd8\xffafter', 'latin1');
  const pictures = [{ path: 'a.png', caption: `Before ${secret}` }, { path: 'b.jpg', caption: 'After' }, { path: 'a.png', caption: 'Phone' }];
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, pictures }, worktreeFiles: { 'a.png': png, 'b.jpg': jpeg }, uploadErrors: [undefined, new Error(`HTTP 500 ${secret}`)] });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.artifactUploads.map((upload) => [upload.filename, upload.mimeType, Buffer.from(upload.bytes), upload.sourceKey, upload.source]), [
    [`${TICKET_ID}-1.png`, 'image/png', png], [`${TICKET_ID}-2.jpg`, 'image/jpeg', jpeg], [`${TICKET_ID}-3.png`, 'image/png', png],
  ].map((upload, index) => [...upload, `bullpen-result/${runId}/${index}`, { external: false, source: 'bullpen-result', ticket: TICKET_ID }]));
  const problem = '"After" could not be uploaded: HTTP 500 [redacted]';
  assert.ok(String(patches(h).at(-1)?.['result']).includes(`\n\nPictures:\n\n![Before  redacted](artifact:ART-1)\n\n![Phone](artifact:ART-3)\n\nPictures that could not be shown:\n- ${problem}`));
  const shown = h.events().filter((event) => ['result_pictures', 'done', 'run_end'].includes(event.kind));
  assert.deepEqual(shown.map((event) => event.kind), ['result_pictures', 'done', 'run_end']);
  assert.deepEqual(shown[0]?.payload, { runId, shown: 2, problems: [problem] });
});

test('BULLPEN-273: a design choice is asked once, after the ticket is blocked, with only the last result\'s pictures; a refused or failed ask is recorded without secrets', NEEDS_PICTURE_READER, async () => {
  const secret = SECRETS['github-token'] ?? '';
  const png = Buffer.from('\x89PNG\r\n\x1a\none', 'latin1');
  const jpeg = Buffer.from('\xff\xd8\xfftwo', 'latin1');
  const choice = { question: 'Which header?', options: ['Tall', 'Short'], images: ['a.png', 'b.jpg'] };
  const asked = { ticket: TICKET_ID, question: choice.question, options: choice.options, images: [png, jpeg] };
  const blocked = { ...BLOCKED_RESULT, choice };
  const retried = { fixtures: ['stream-overflow-ok.jsonl', 'stream-ok.jsonl'], ticketFields: { implementationModel: 'haiku' } };
  const both = { 'a.png': png, 'b.jpg': jpeg };
  const ok = async (): Promise<string> => `asked (ask 7) ${secret}`;
  const done = { status: 'done', outcome: 'asked (ask 7) [redacted]' };
  const cases: [string, FakeOptions, () => Promise<string>, unknown[], Record<string, unknown>[]][] = [
    ['asked', { result: blocked, worktreeFiles: both }, ok, [asked], [done]],
    ['send failed', { result: blocked, worktreeFiles: both }, async () => { throw new Error(`album refused ${secret}`); }, [asked], [{ status: 'failed', message: 'album refused [redacted]' }]],
    ['picture missing', { result: blocked, worktreeFiles: { 'a.png': png } }, ok, [], [{ status: 'refused', message: '"b.jpg" could not be read' }]],
    ['picture outside the worktree', { result: { ...blocked, choice: { ...choice, images: ['a.png', '../b.jpg'] } }, worktreeFiles: both }, ok, [], [{ status: 'refused', message: '"../b.jpg" is not a path inside the worktree' }]],
    ['done result', { result: { ...DONE_RESULT, choice }, worktreeFiles: both }, ok, [], []],
    ['retry finished the ticket', { ...retried, results: [{ ...HAIKU_BLOCKED, choice }, DONE_RESULT], worktreeFiles: both }, ok, [], []],
    ['retry asked something else', { ...retried, results: [{ ...HAIKU_BLOCKED, choice: { ...choice, question: 'Old question?' } }, blocked], worktreeFiles: both }, ok, [asked], [done]],
  ];
  for (const [name, options, answer, questions, recorded] of cases) {
    const seen: unknown[] = [];
    const h = makeHarness({ fixture: 'stream-ok.jsonl', ...options, askWithImages: async (question, { wbCalls }) => {
      assert.deepEqual(wbCalls.filter((call) => call.method === 'updateTicket').map((call) => (call.args[2] as Record<string, unknown>)['status']), ['blocked'], name);
      seen.push({ ...question, images: question.images.map((image) => Buffer.from(image)) });
      return answer();
    } });
    const runId = await dispatchAndWait(h);
    assert.deepEqual(seen, questions, name);
    assert.deepEqual(h.events().filter((event) => event.kind === 'choice_ask').map((event) => event.payload), recorded.map((payload) => ({ runId, ...payload })), name);
  }
});

test('BULLPEN-94: a run records its setup and dependency times only with BULLPEN_SETUP_TIMING on', async () => {
  for (const [setupTiming, expected] of [[true, 1], [false, 0]] as const) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, setupTiming });
    await dispatchAndWait(h);
    const timings = h.events().filter((e) => e.kind === 'setup_timing');
    assert.equal(timings.length, expected, `setupTiming ${setupTiming}`);
    if (expected === 1) assert.deepEqual(timings[0]?.payload['deps'], 'off');
    if (expected === 1) assert.deepEqual(Object.keys(timings[0]?.payload ?? {}).sort(), ['deps', 'depsMs', 'prepareMs', 'runId', 'sinceDispatchMs']);
  }
});

test('BULLPEN-94: a coord run starts with its ready dependencies named in the prompt; a guarded run never uses the snapshots', async () => {
  const calls: Array<Parameters<NonNullable<SupervisorDeps['depsReadier']>>[0]> = [];
  const depsReadier: SupervisorDeps['depsReadier'] = async (input) => {
    calls.push(input);
    return { outcome: 'hit' };
  };
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, setupTiming: true, depsReadier });
  await dispatchAndWait(h);
  assert.equal(calls[0]?.worktreeDir, h.spawns[0]?.cwd);
  assert.match(h.spawns[0]?.args.join(' ') ?? '', /## Dependencies\n- Bullpen installed this project's npm dependencies/);
  assert.equal(h.events().find((e) => e.kind === 'setup_timing')?.payload['deps'], 'hit');
  const guarded = deniedHarness({ depsReadier });
  await dispatchAndWait(guarded);
  assert.equal(calls.length, 1, 'the guarded run never asked');
  assert.doesNotMatch(guarded.spawns[0]?.args.join(' ') ?? '', /## Dependencies/);
});

test('BULLPEN-115: a blocked run whose reason came back files one check ticket for the project, needing a spec', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail on main' } });
  appendEvent(h.db, new Redactor(), { actor: 'bullpen', kind: 'blocked', project: 'overpour', ticket: 'POUR-3', payload: { reason: 'tests fail on main' } });
  await dispatchAndWait(h);
  const filed = h.wbCalls.filter((call) => call.method === 'createTicket');
  assert.equal(filed.length, 1);
  assert.equal(filed[0]?.agent, 'bullpen-check-loop');
  const input = filed[0]?.args[0] as Record<string, unknown>;
  assert.deepEqual([input['projectId'], input['status'], input['labels']], ['pour', 'needs_spec', ['slop-proof', 'check']]);
  assert.match(String(input['description']), /POUR-3, POUR-7/);
  assert.equal(h.events().filter((event) => event.kind === 'check_filed').length, 1, 'BULLPEN-867');
  const first = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail on main' } });
  await dispatchAndWait(first);
  assert.equal(first.wbCalls.filter((call) => call.method === 'createTicket').length, 0, 'a first blocker files nothing');
});

test('BULLPEN-130: a finished run stores its micro-retro, and the second report of the same gap files one check ticket', async () => {
  const retro = { wrong_or_missing: 'the proof block gives no hint which line is missing' };
  const first = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, retro } });
  await dispatchAndWait(first);
  assert.equal(first.events().filter((e) => e.kind === 'retro').length, 1);
  assert.equal(first.wbCalls.filter((call) => call.method === 'createTicket').length, 0, 'one report files nothing');
  const second = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, retro } });
  appendEvent(second.db, new Redactor(), { actor: 'retro', kind: 'retro', project: 'overpour', ticket: 'POUR-3', payload: { wrongOrMissing: retro.wrong_or_missing } });
  await dispatchAndWait(second);
  const filed = second.wbCalls.filter((call) => call.method === 'createTicket');
  assert.equal(filed.length, 1);
  assert.equal(filed[0]?.agent, 'bullpen-check-loop');
  assert.deepEqual((filed[0]?.args[0] as Record<string, unknown>)['labels'], ['self-improvement', 'slop-proof', 'check']);
  assert.equal(second.events().filter((event) => event.kind === 'check_filed').length, 1, 'BULLPEN-867');
});

test('BULLPEN-115: a done fix for a check-labelled ticket that changed no test says so in its summary; one that changed a test does not', async () => {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const run = async (changed: string[]): Promise<string> => {
    let listings = 0;
    const h = makeHarness({
      fixture: 'stream-ok.jsonl',
      result: { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: head } },
      claimLabels: ['correction-check'],
      liveCheckOff: true,
      gitResult: (args) => {
        if (args[0] === 'ls-remote') { listings += 1; return { code: 0, stdout: `${listings === 1 ? base : head}\trefs/heads/main\n` }; }
        if (args.includes('log')) return { code: 0, stdout: rawDiff(changed) };
        return undefined;
      },
    });
    await dispatchAndWait(h);
    return JSON.stringify(finalTicketWrite(h));
  };
  assert.ok((await run(['src/web/health.ts'])).includes(MISSING_CHECK_NOTE));
  assert.ok(!(await run(['src/web/health.ts', 'src/web/health.test.ts'])).includes(MISSING_CHECK_NOTE));
});

test('BULLPEN-272: a retried run and a run with no result each report once, with every attempt counted and each cost kept to its own attempt', async () => {
  const cases: [string, FakeOptions, unknown[], unknown[], unknown[][]][] = [
    ['retried on Opus', { fixtures: ['stream-overflow-ok.jsonl', 'stream-ok.jsonl'], ticketFields: { implementationModel: 'haiku' }, results: [HAIKU_BLOCKED, DONE_RESULT] },
      [6, 'succeeded'], ['done', 2.5, 0], [['sess-fixture-overflow', 1, 2.5], ['sess-fixture-1', 2, null]]],
    ['no result', { fixture: 'stream-ok.jsonl' }, [6, 'failed'], ['blocked', null, 0], [['sess-fixture-1', 1, null]]],
  ];
  for (const [name, options, reported, row, usage] of cases) {
    const runReports: AgentRunReport[] = [];
    const h = makeHarness({ ...options, runReports });
    const runId = await dispatchAndWait(h);
    const toolCalls = h.events().filter((event) => event.kind === 'tool_use').length;
    assert.ok(toolCalls > 0, name);
    assert.deepEqual(runReports.map((report) => [report.runKey, report.toolCalls, report.turns, report.outcome]), [[runId, toolCalls, ...reported]], name);
    const run = h.runRow(runId);
    assert.deepEqual([run?.['status'], run?.['cost_usd'], run?.['cost_complete']], row, name);
    const rows = h.db.prepare('SELECT session_id, attempt, estimated_cost_usd, run_id, ticket_id FROM usage_rows ORDER BY attempt').all();
    assert.deepEqual(rows.map((each) => Object.values(each)), usage.map((each) => [...each, runId, TICKET_ID]), name);
  }
});

test('BULLPEN-272: a run is noted, ended, diagnosed and reported in that order, and a failed retro or diagnostic ticket stops none of it', async () => {
  const secret = SECRETS['github-token'] ?? '';
  const retro = { slowed_by: `the token ${secret} was printed`, wrong_or_missing: 'the release step has no dry run' };
  const ends = new Set(['blocked', 'retro', 'error', 'run_end', 'run_diagnostic']);
  const cases: [string, FakeOptions, string, string[]][] = [
    ['blocked with a retro', { result: { ...HAIKU_BLOCKED, retro } }, 'retro', ['blocked', 'error', 'retro', 'error', 'run_end']],
    ['no result', {}, 'run_diagnostic', ['blocked', 'run_end', 'run_diagnostic', 'error']],
  ];
  for (const [name, options, stage, order] of cases) {
    const runReports: AgentRunReport[] = [];
    const h = makeHarness({ fixture: 'stream-ok.jsonl', createTicketFails: true, runReports, ...options });
    h.db.exec("CREATE TEMP TRIGGER report_before_row BEFORE UPDATE OF status ON runs WHEN NEW.status = 'blocked' AND (SELECT outcome FROM run_reports WHERE run_id = NEW.id) IS NULL BEGIN SELECT RAISE(ABORT, 'row ended before its report'); END");
    for (const past of ['old-1', 'old-2']) {
      const seen = await dispatchAndWait(h);
      h.db.prepare('UPDATE run_diagnostics SET run_id = ? WHERE run_id = ?').run(past, seen);
    }
    const before = h.events().length;
    runReports.length = 0;
    const runId = await dispatchAndWait(h);
    const after = h.events().slice(before).filter((event) => ends.has(event.kind));
    assert.deepEqual(after.map((event) => event.kind), order, name);
    assert.deepEqual(after.filter((event) => event.kind === 'error').at(-1)?.payload, { runId, stage, message: 'could not file the ticket' }, name);
    assert.deepEqual([h.runRow(runId)?.['status'], runReports.map((report) => [report.runKey, report.outcome])], ['blocked', [[runId, 'failed']]], name);
    assert.equal(JSON.stringify([h.events(), h.wbCalls.filter((call) => call.method === 'createTicket')]).includes(secret), false, `${name}: no secret in an event or a ticket`);
  }
});

test('BULLPEN-265: a run is told the lessons Kevin put in use for its project, and which ones is recorded', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const insert = h.db.prepare("INSERT INTO lessons (sandbox, summary, state, guidance, scope, proposed_at, expires_at) VALUES ('coord', 'model text', 'active', ?, ?, '2026-11-01', '2027-01-01T00:00:00.000Z')");
  insert.run('Install the packages first.', '["overpour"]');
  insert.run('Not for this project.', '["second"]');
  const runId = await dispatchAndWait(h);
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /## Lessons from earlier runs\n[^\n]*\n- Lesson 1 \(until 2027-01-01\): Install the packages first\.\n/);
  assert.ok(!prompt.includes('Not for this project.') && !prompt.includes('model text'));
  assert.deepEqual(h.events().filter((event) => event.kind === 'lesson').map((event) => event.payload), [{ runId, change: 'given', lessons: [1] }]);
});

const seedDirs = (h: Harness): string[] => readdirSync(join(h.dataDir, 'guarded-push')).filter((name) => name.startsWith('seed-'));

const workDirIn = (h: Harness, reposDir: string): string => join(h.dataDir, reposDir, `overpour--${TICKET_ID}`);

test('BULLPEN-275: a worktree that cannot be added leaves no seed dir, run dir or work dir, in a normal and a guarded run', async () => {
  const gitResult = (args: string[]): { code: number; stdout: string } | undefined => (args[0] === 'worktree' && args[2] === '-B' ? { code: 128, stdout: '' } : undefined);
  const cases: Array<[Harness, string]> = [
    [makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult }), 'repos'],
    [deniedHarness({ gitResult }), 'guarded-repos'],
  ];
  for (const [h, reposDir] of cases) {
    const runId = await dispatchAndWait(h);
    assert.equal(h.spawns.length, 0, reposDir);
    assert.equal(h.runRow(runId)?.['outcome'], 'setup_failed', reposDir);
    assert.match(String(lastBlocker(h)['reason']), /git worktree failed \(exit 128\)/, reposDir);
    assert.deepEqual(seedDirs(h), [], reposDir);
    assert.equal(existsSync(join(h.dataDir, 'run', runId)), false, reposDir);
    assert.equal(existsSync(workDirIn(h, reposDir)), false, reposDir);
  }
});

test('BULLPEN-275: a tool repo that cannot be fetched drops the project seed already made and creates no run dir', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, failToolClone: true });
  await dispatchAndWait(h);
  assert.equal(h.seedInputs.length, 2);
  assert.deepEqual(seedDirs(h), []);
  assert.deepEqual(h.fsCalls.filter((c) => c.op === 'writeNewFile' || c.op === 'mkdirNew'), []);
});

test('BULLPEN-275: a coordinator credential that cannot be read stops setup before a GitHub token is read or anything is fetched', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, failSecret: 'claude-oauth-token' });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['outcome'], 'setup_failed');
  assert.equal(h.secretReads.get('github-token'), undefined);
  assert.equal(h.secretReads.get('github-keg-cli-token'), undefined);
  assert.equal(h.seedInputs.length, 0);
});

test('BULLPEN-275: a stop during setup spawns no coordinator and removes the run dir and work dir', async () => {
  let reached = false;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT,
    onGit: async (args) => {
      if (args[0] !== 'worktree' || args[2] !== '-B') return;
      reached = true;
      await gate;
    },
  });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const runId = guard.runId ?? '';
  await waitFor(() => reached);
  const stopped = h.sup.stop(runId, 'Kevin asked to stop');
  release();
  await stopped;
  assert.equal(h.spawns.length, 0);
  assert.equal(h.runRow(runId)?.['status'], 'stopped');
  assert.equal(existsSync(join(h.dataDir, 'run', runId)), false);
  assert.equal(existsSync(workDirIn(h, 'repos')), false);
});

test('BULLPEN-275: a work dir of a sandbox whose user is not configured is kept, with a warning and no git', async () => {
  const h = makeHarness({});
  const workDir = workDirIn(h, 'guarded-repos');
  mkdirSync(workDir, { recursive: true });
  h.db
    .prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, worktree, started_at) VALUES ('old-run', 'overpour', ?, 0, 'running', ?, ?, '2026-11-30T00:00:00Z')")
    .run(TICKET_ID, CLAIM_TOKEN, workDir);
  await h.sup.reconcileOnStartup();
  assert.ok(existsSync(workDir));
  assert.ok(h.events().some((e) => e.kind === 'warn' && String(e.payload['message']).includes('the guarded user is not configured')));
  assert.equal(h.gitCalls.length, 0);
});

test('BULLPEN-275: dependencies that could not be installed are recorded, not named in the prompt, and the run goes on', async () => {
  const depsReadier: SupervisorDeps['depsReadier'] = async () => ({ outcome: 'failed', reason: 'npm ci exited 1' });
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, setupTiming: true, depsReadier });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.doesNotMatch(h.spawns[0]?.args.join(' ') ?? '', /## Dependencies/);
  const timing = h.events().find((e) => e.kind === 'setup_timing')?.payload;
  assert.deepEqual([timing?.['deps'], timing?.['depsReason']], ['failed', 'npm ci exited 1']);
});

async function loseLease(h: Harness, options: FakeOptions): Promise<void> {
  const landed = (): number => h.wbCalls.filter((call) => call.method === 'heartbeat_done').length;
  options.heartbeatError = 409;
  const before = landed();
  await waitFor(() => landed() > before);
}

test('BULLPEN-277: a lease lost while a proposal is filed hands no pull request to the watch', async () => {
  const options: FakeOptions = { fixture: 'stream-ok.jsonl', result: { ...PR_DONE_RESULT, proposal: PROPOSAL }, heartbeatMs: 20, gitResult: mainListing([MAIN_BEFORE]), overpourDeploy: { kind: 'none' }, overpourDelivery: 'pr', pullViews: [pullView()] };
  const h = makeHarness(options);
  options.duringProposal = () => loseLease(h, options);
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'lost_claim');
  assert.deepEqual(writes(h.wbCalls), []);
  assert.equal(h.pullReads.length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
});

test('BULLPEN-277: a lease lost during the first Keg read hands no run to the self-deploy wait', async () => {
  let answer = (): void => undefined;
  const selfDeployGate = new Promise<void>((resolve) => { answer = resolve; });
  const options: FakeOptions = { ...SELF_DEPLOY_OPTIONS, fixture: 'stream-ok.jsonl', result: DONE_RESULT, heartbeatMs: 20, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [selfDeployView('watching', { workbench_task_id: TICKET_ID })], selfDeployGate };
  const h = makeHarness(options);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await waitFor(() => h.selfDeployReads.length === 1);
  await loseLease(h, options);
  answer();
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.runRow(guard.runId ?? '')?.['status'], 'lost_claim');
  assert.equal(h.runRow(guard.runId ?? '')?.['self_deploy_since'], null);
  assert.deepEqual(writes(h.wbCalls), []);
});

test('BULLPEN-277: a stored pull request watch is picked up after a restart and closed', async () => {
  const h = prHarness({ heartbeatMs: 10, pullViews: [pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })] });
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES ('old-run', 'overpour', ?, 0, 'review', '2026-11-30T00:00:00Z')").run(TICKET_ID);
  h.db.prepare("INSERT INTO pr_watches (run_id, project, ticket, pr_url, since, unreachable_since) VALUES ('old-run', 'overpour', ?, ?, '2026-11-30T00:00:00Z', NULL)").run(TICKET_ID, PR_URL);
  h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined });
  await h.sup.reconcileOnStartup();
  h.sup.startBackgroundChecks();
  await waitFor(() => h.runRow('old-run')?.['status'] === 'done');
  await h.sup.stopBackgroundChecks();
  assert.deepEqual(patches(h).map((p) => p['status']), ['done']);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
});

test('BULLPEN-277: a merged pull request closes its ticket and starts the push check once, however often it is rechecked', async () => {
  const deploys: PushDeployDone[] = [];
  const h = prHarness({ overpourDeploy: { kind: 'push' }, pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })], onPushDeployDone: (deploy) => deploys.push(deploy) });
  await dispatchAndWait(h);
  assert.equal(deploys.length, 0, 'nothing is live while the pull request is open');
  await Promise.all([h.sup.recheckPullRequests(), h.sup.recheckPullRequests()]);
  await h.sup.recheckPullRequests();
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked', 'done']);
  assert.equal(h.events().filter((e) => e.kind === 'done').length, 1);
  assert.deepEqual(deploys.map((deploy) => [deploy.project.name, deploy.ticket, deploy.commit]), [['overpour', TICKET_ID, 'a'.repeat(40)]]);
});

test('BULLPEN-277: a live check that fails after a merge blocks the ticket and starts no push check', async () => {
  const deploys: PushDeployDone[] = [];
  const failed: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: not_met', cause: 'verification' };
  const h = prHarness({ overpourDeploy: { kind: 'push' }, liveCheck: failed, pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })], onPushDeployDone: (deploy) => deploys.push(deploy) });
  const runId = await dispatchAndWait(h);
  await h.sup.recheckPullRequests();
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked', 'blocked']);
  assert.equal(lastBlocker(h)['reason'], failed.reason);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.deepEqual(h.liveChecks.map((check) => check.releaseVerified), [false]);
  assert.deepEqual(deploys, []);
});

test('BULLPEN-277: a self-deploy Keg finishes later is live checked, then closed exactly once', async () => {
  const failed: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: not_met', cause: 'verification' };
  for (const [liveCheck, status] of [[undefined, 'done'], [failed, 'blocked']] as const) {
    const views = [selfDeployView('watching', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)];
    const h = selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: views, ...(liveCheck === undefined ? {} : { liveCheck }) });
    const runId = await dispatchAndWait(h);
    await Promise.all([h.sup.recheckSelfDeploys(), h.sup.recheckSelfDeploys()]);
    await h.sup.recheckSelfDeploys();
    assert.deepEqual(patches(h).map((p) => p['status']), [status], status);
    assert.equal(h.runRow(runId)?.['status'], status, status);
    assert.equal(h.events().filter((e) => e.kind === 'run_end').length, 1, status);
    assert.equal(h.events().filter((e) => e.kind === status).length, 1, status);
    assert.deepEqual(h.liveChecks.map((check) => check.releaseVerified), [true], status);
  }
});

test('BULLPEN-277: every coordinator process is stopped again after the run, before Bullpen pushes', async () => {
  const seen: number[] = [];
  const holder: { h?: Harness } = {};
  const count = (): number => kills(holder.h?.guardedExecCalls ?? []);
  const h = deniedHarness({ onDispatchAudit: () => seen.push(count()), onGuardedPush: () => { seen.push(count()); } });
  holder.h = h;
  await dispatchAndWait(h);
  assert.equal(seen.length, 2);
  assert.ok((seen[1] ?? 0) > (seen[0] ?? 0), `kill-all counts at spawn and at push: ${seen.join(', ')}`);
});

test('BULLPEN-277: a GitHub token that cannot be read at push time pushes nothing and blocks the ticket', async () => {
  let readsBeforePush = 0;
  const holder: { h?: Harness } = {};
  const counted = deniedHarness({ onGuardedPush: () => { readsBeforePush = holder.h?.secretReads.get('github-token') ?? 0; } });
  holder.h = counted;
  await dispatchAndWait(counted);
  const h = deniedHarness({ failSecret: 'github-token', failSecretAfterReads: readsBeforePush - 1 });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1, 'setup succeeded');
  assert.equal(h.guardedInputs.length, 0);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.match(String(lastBlocker(h)['reason']), /could not set up its check .*pushed nothing/);
});

const BLOCKED_DEPLOY_CHANGE = { configChangeRequest: 'INFRA-221' };

test('BULLPEN-278: with every early gate shut they answer in order, P0 lifts none of them, and nothing is minted or started', async () => {
  let healing: string | undefined = 'memory: full';
  let release: string | undefined = 'a release waits';
  const h = makeHarness({
    ...MINT_PATH,
    overpourWorkbenchProject: 'bench',
    ticketLabels: ['human-only'],
    dispatchHold: () => healing,
    releaseHold: () => release,
    pacer: () => ({ admit: async () => pacing, observe: () => undefined, onLimitHit: () => undefined, limitReached: () => false }),
  });
  let pacing: PacerDecision = PAUSED;
  const input: { project: string; ticket: string; directiveId: number | undefined; priority: number; autonomous: boolean; approvedFingerprint?: string } = { project: 'overpour', ticket: TICKET_ID, directiveId: undefined, priority: 0, autonomous: true };
  placeHold(h.db, new Redactor(), { ticket: TICKET_ID, reason: 'wait', actor: 'kevin', until: undefined, now: new Date() });
  writeLiveOverride(h.db, 'starts_paused', { value: 1, setBy: 'kevin', setAt: new Date() });
  appendEvent(h.db, new Redactor(), { actor: 'bullpen', kind: 'blocked', project: 'overpour', payload: BLOCKED_DEPLOY_CHANGE });
  recordGithubAuthFailure(h.db, new Redactor(), new Date(), { project: 'overpour', ticket: 'POUR-9', secretName: 'github-token' });
  const lifts: Array<[string, () => void]> = [
    ['held by Kevin: wait', () => h.db.prepare('DELETE FROM ticket_holds').run()],
    ['healing_hold', () => { healing = undefined; }],
    ['release_waiting', () => { release = undefined; }],
    ['starts_paused', () => clearLiveOverride(h.db, 'starts_paused')],
    ['deploy_paused', () => h.db.prepare("DELETE FROM events WHERE kind = 'blocked'").run()],
    ['github_auth_paused', () => recordGithubAuthAccepted(h.db, new Redactor())],
    ['start_unapproved', () => { input.approvedFingerprint = 'approved'; }],
    ['usage_paused', () => { pacing = { allow: true, band: 'daytime' }; }],
    ['no_directive', () => { input.directiveId = 0; }],
    ['human_only', () => undefined],
  ];
  for (const [reason, lift] of lifts) {
    assert.deepEqual(await h.sup.dispatch(input), { ok: false, reason }, reason);
    assert.deepEqual([h.mints.length, h.spawns.length, h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n']], [0, 0, 0], reason);
    lift();
  }
});

test('BULLPEN-278: a gate that shuts while the credential is minted revokes it once and starts nothing, logging and revoking in its own order', async () => {
  const now = new Date('2026-12-15T17:00:00Z');
  const eventFirst = ['refused', 'error'];
  const revokeFirst = ['error', 'refused'];
  type LateCase = [name: string, options: FakeOptions, during: (h: Harness) => void, reason: string, logged: string, order: string[], autonomous?: boolean];
  const approvedFingerprint = 'approved';
  const cases: LateCase[] = [
    ['directive ended', {}, (h) => DEACTIVATE_DURING_MINT(h.db), 'inactive_directive', 'inactive_directive', eventFirst],
    ['leftover work dir being removed', {}, (h) => {
      mkdirSync(join(h.dataDir, 'repos', `overpour--${TICKET_ID}`), { recursive: true });
      void h.sup.cleanupLeftoverWorkDirs();
    }, 'repo_busy', 'repo_busy', eventFirst],
    ['prototype ticket edited', {}, (h) => h.db.prepare("INSERT INTO prototype_tickets (ticket, name, step, fingerprint) VALUES (?, 'films', 'build', 'old')").run(TICKET_ID), 'prototype_limit', 'prototype_limit', eventFirst],
    ['starts paused', {}, (h) => writeLiveOverride(h.db, 'starts_paused', { value: 1, setBy: 'kevin', setAt: now }), 'starts_paused', 'starts_paused', eventFirst],
    ['overflow cap spent', { pacer: () => recordingPacer(PAUSED).pacer, now, failoverCaps: { apiCreditMonthlyUsd: 90, openrouterMonthlyUsd: 0 } }, (h) => insertOverflowCost(h.db, now, 90), 'usage_paused', 'usage_paused', revokeFirst],
    ['prototype runs used up', { overpourPrototype: 'films', coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER }, (h) => {
      for (let i = 0; i < 6; i += 1) h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'overpour', ?, 0, 'done', ?)").run(`earlier-${i}`, `POUR-${20 + i}`, now.toISOString());
    }, 'prototype_limit', 'prototype_limit', eventFirst],
  ];
  for (const [name, options, during, reason, logged, order] of cases) {
    const h: Harness = makeHarness({ ...MINT_PATH, ...options, revokeError: new KegError('keg unreachable', 0), duringMint: () => during(h) });
    const runsBefore = (): unknown => h.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE ticket = ?").get(TICKET_ID)?.['n'];
    const directive = createDirective(h.db, new Redactor(), 'direct', 'ship it');
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: directive.id, ...QUEUE_DISPATCH, approvedFingerprint });
    assert.deepEqual(guard, { ok: false, reason }, name);
    assert.deepEqual([h.mints.length, h.revokes.length, h.spawns.length, runsBefore()], [1, 1, 0, 0], name);
    const trail = h.events().filter((e) => e.kind === 'refused' || e.payload['stage'] === 'keg_revoke');
    assert.deepEqual(trail.map((e) => e.kind), order, name);
    assert.equal(trail.find((e) => e.kind === 'refused')?.payload['reason'], logged, name);
    if (name === 'prototype runs used up') assert.equal(trail.find((e) => e.kind === 'refused')?.payload['detail'], PROTOTYPE_BUDGET_REASON, 'BULLPEN-566: a late refusal for used-up runs keeps its detail');
  }
});

test('BULLPEN-278: a prototype with its automatic runs used up is refused before any mint', async () => {
  const h = makeHarness({ ...MINT_PATH, overpourPrototype: 'films', coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER });
  for (let i = 0; i < 6; i += 1) h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'overpour', ?, 0, 'done', ?)").run(`earlier-${i}`, `POUR-${20 + i}`, new Date().toISOString());
  assert.deepEqual(await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH }), { ok: false, reason: 'prototype_limit' });
  assert.deepEqual([h.mints.length, h.wbCalls.length], [0, 0]);
});

const RESTARTED_CASE = 'a restarted attempt does not use up an attempt';

async function dispatchRestarted(h: Harness): Promise<string> {
  const runId = await dispatchRunning(h);
  assert.equal(h.sup.restartAttempt(runId, 'no output'), true);
  await h.sup.whenIdle(runId);
  return runId;
}

function stopPoints({ records }: RecordedRun): [number, number, boolean][] {
  return records.flatMap((lines, index) => Array.from({ length: lines.length + 1 }, (_, stoppedAfter): [number, number, boolean] => [index + 1, stoppedAfter, stoppedAfter === lines.length]));
}

function finishSaving(db: DatabaseSync, run: RecordedRun): void {
  const last = run.records.length;
  const length = run.records[last - 1]?.length ?? 0;
  const columns = ['run_id', 'attempt', 'model', 'granted_usd', 'started_at', 'pass', 'pass_attempt', 'earlier_result_left', 'restarted', 'result'];
  const insert = db.prepare(`INSERT OR REPLACE INTO run_attempts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of run.h.db.prepare('SELECT * FROM run_attempts').all()) insert.run(...columns.map((column) => row[column] ?? null));
  saveRecords(db, run, last, length);
}

function assertRebuildsFrom(run: RecordedRun, [attempt, stoppedAfter, ended]: [number, number, boolean], whole: Rebuilt, events: unknown, label: string): void {
  const at = `${label}: attempt ${attempt} stopped after record ${stoppedAfter}`;
  const db = savedUpTo(run, attempt, stoppedAfter);
  const early = rebuildSaved(db, run);
  if (!ended) assert.equal(early.kind, 'unresolved', at);
  assert.ok(early.kind !== 'coordinator_decided' || early.decision.kind === (whole.kind === 'coordinator_decided' && whole.decision.kind), at);
  finishSaving(db, run);
  assert.deepEqual(rebuildSaved(db, run), whole, at);
  assert.deepEqual(writtenBy(db), events, at);
}

function decisionOf(rebuilt: Rebuilt): unknown {
  return rebuilt.kind === 'coordinator_decided' ? rebuilt.decision : rebuilt;
}

function writtenBy(db: DatabaseSync): unknown {
  return db.prepare('SELECT kind, payload FROM events ORDER BY id').all();
}

const REBUILD_CASES: [string, FakeOptions, [string, number][], string[]][] = [
  ['an error, then a done result', { fixtures: ['stream-error.jsonl', 'stream-ok.jsonl'], results: [undefined, DONE_RESULT] }, [['stream-error.jsonl', 0], ['stream-ok.jsonl', 0]], ['failed', 'finished']],
  ['both attempts fail', { fixture: 'stream-error.jsonl', exit: 1 }, [['stream-error.jsonl', 1], ['stream-error.jsonl', 1]], ['failed', 'failed']],
  ['blocked on a cheaper model, then done on Opus', { fixture: 'stream-ok.jsonl', ...CHEAPER, results: [STUCK_RESULT, DONE_RESULT] }, [['stream-ok.jsonl', 0], ['stream-ok.jsonl', 0]], ['finished', 'finished']],
  ['a result kept although the attempt ended in an error', { fixture: 'stream-ok.jsonl', result: DONE_RESULT, exit: 1 }, [['stream-ok.jsonl', 1]], ['finished']],
  ['a usage limit', { fixture: 'stream-limit.jsonl', exit: 1 }, [['stream-limit.jsonl', 1]], ['limit_hit']],
  ['a visual edit moves the run to Opus', { fixture: 'stream-visual-edit.jsonl', ...CHEAPER, results: [DONE_RESULT, DONE_RESULT], delayMs: [10_000, 0] }, [['stream-visual-edit.jsonl', 143], ['stream-visual-edit.jsonl', 0]], ['visual', 'finished']],
  ['an API credit key that is used up', { fixture: 'stream-billing-error.jsonl', exit: 1, pacer: () => recordingPacer(PAUSED).pacer, failoverCaps: API_CREDIT_ONLY }, [['stream-billing-error.jsonl', 1]], ['credit_exhausted']],
  [RESTARTED_CASE, { fixture: 'stream-ok.jsonl', results: [undefined, DONE_RESULT], delayMs: [5_000, 0] }, [['stream-ok.jsonl', 143], ['stream-ok.jsonl', 0]], ['restart', 'finished']],
];

for (const [label, options, attempts, verdicts] of REBUILD_CASES) {
  test(`BULLPEN-525: a run of several attempts, saved by the supervisor, rebuilds from any point to the decision the run reached: ${label}`, async () => {
    const h = makeHarness(options);
    const runId = label === RESTARTED_CASE ? await dispatchRestarted(h) : await dispatchAndWait(h);
    const live = readRunFact(h.db, runId, 'coordinatorDecision');
    assert.ok(live.known, label);
    const run: RecordedRun = { h, runId, records: attempts.map(([fixture, code]) => fixtureRecords(fixture, code)) };
    const lastAttempt = attempts.length;
    const lastLength = run.records.at(-1)?.length ?? 0;
    const uninterrupted = savedUpTo(run, lastAttempt, lastLength);
    const whole = rebuildSaved(uninterrupted, run);
    assert.deepEqual(whole.kind === 'coordinator_decided' ? [asSaved(whole.decision), whole.attempts] : whole, [asSaved(live.value), verdicts], label);
    const decided = savedUpTo(run, lastAttempt, lastLength, true);
    assert.deepEqual(decisionOf(rebuildSaved(decided, run)), decisionOf(whole), `${label}: with the decision saved`);
    decided.prepare('DELETE FROM run_attempts WHERE attempt = ?').run(lastAttempt);
    assert.equal(rebuildSaved(decided, run).kind, 'unresolved', `${label}: the last attempt was never saved`);
    for (const point of stopPoints(run)) assertRebuildsFrom(run, point, whole, writtenBy(uninterrupted), label);
  });
}
