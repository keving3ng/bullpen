import { applyModelSettings } from '../model-roles.js';
import { HELD_PROJECT_REASON } from '../dispatch-authority.js';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Redactor } from '../store/redact.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { AgentRunReport } from '../clients/workbench.js';
import type { Notice } from '../messaging/notifier.js';
import { readRunState } from '../store/run-state.js';
import { insertAgentRun, recordAgentRunLost, saveAgentRecords, startAgentRun } from '../store/agent-runs.js';
import { createServer } from 'node:http';
import { createAgentIntake } from './reporter/intake.js';
import type { RemoteRuntime } from './reporter/remote-attempt.js';
import type { Job } from './reporter/contract.js';
import type { ProjectConfig } from '../config.js';
import { createGitRunner } from './git.js';
import { readRunFact } from './run-facts.js';
import type { Rebuilt } from './run-rebuild.js';
import type { DispatchRequest } from './supervisor.js';
import type { LiveCheckOutcome } from './live-check.js';
import { upsertHold } from '../store/holds.js';
import { listRecentRuns } from '../store/runs.js';
import { DEPLOY_RETRY_ACTION, retryPendingDeploys } from './deploy-retry.js';
import type { DeployRetryDeps } from './deploy-retry.js';
import { isBarredFromRedeploy } from '../dispatch-authority.js';
import { TICKET_ID, QUEUE_DISPATCH, CLAIM_TOKEN, SECRETS, DONE_RESULT, PROTOTYPE_USER, makeHarness, dispatchAndWait, writes, COORD_USER, waitFor, rawDiff, DOCS_BASE, DOCS_HEAD, PR_URL, PR_DONE_RESULT, MAIN_BEFORE, mainListing, prHarness, patches, CHECKED, COMMITTED_RESULT, deniedHarness, dispatchRunning, PROPOSAL, BLOCKED_RESULT, STUCK_RESULT, CHEAPER, fixtureRecords, savedUpTo, saveRecords, rebuildSaved, asSaved } from './supervisor-harness.test.js';
import type { FakeOptions, Harness, RecordedRun } from './supervisor-harness.test.js';

function spoilingFact(name: string): string[] {
  return [`DELETE FROM run_facts WHERE name = '${name}'`, `UPDATE run_facts SET value = '{' WHERE name = '${name}'`];
}

function rebuildSpoiled(run: RecordedRun, sql: string): Rebuilt {
  const db = savedUpTo(run, 1, run.records[0]?.length ?? 0, true);
  db.exec(sql);
  return rebuildSaved(db, run);
}

test('BULLPEN-639: a finished visual run on Sonnet rebuilds as finished, not as needing a visual change', async (t) => {
  applyModelSettings({ revision: 1, models: { ticket_visual: 'sonnet' } });
  t.after(() => applyModelSettings({ revision: 0, models: {} }));
  const h = makeHarness({ fixture: 'stream-visual-edit.jsonl', ticketFields: { complexity: 2 }, ticketLabels: ['ui'], claimLabels: ['ui'], result: DONE_RESULT });
  const run: RecordedRun = { h, runId: await dispatchAndWait(h), records: [fixtureRecords('stream-visual-edit.jsonl', 0)] };
  const rebuilt = rebuildSaved(savedUpTo(run, 1, run.records[0]?.length ?? 0), run);
  assert.deepEqual([rebuilt.kind, rebuilt.kind === 'coordinator_decided' && rebuilt.attempts], ['coordinator_decided', ['finished']]);
});

test('BULLPEN-525: a missing or unreadable saved value is never read as no change or a passed check', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const runId = await dispatchAndWait(h);
  const run: RecordedRun = { h, runId, records: [fixtureRecords('stream-ok.jsonl', 0)] };
  const length = run.records[0]?.length ?? 0;
  const spoiled: [string, string][] = [
    ['the overflow key was never saved', "DELETE FROM run_facts WHERE name = 'overflow'"],
    ['the overflow is not readable', "UPDATE run_facts SET value = 'half a val' WHERE name = 'overflow'"],
    ['the attempt result was never saved', 'UPDATE run_attempts SET result = NULL'],
    ['the attempt result has the wrong shape', `UPDATE run_attempts SET result = '{"exists":true}'`],
    ['an attempt row is missing', 'UPDATE run_attempts SET attempt = 2'],
    ['a row saved before this release', 'UPDATE run_attempts SET pass = NULL, pass_attempt = NULL, earlier_result_left = NULL'],
    ['the restart was saved for the run but for no attempt', "INSERT INTO run_state (run_id, restart_reason) SELECT run_id, 'quiet' FROM run_attempts WHERE true ON CONFLICT(run_id) DO UPDATE SET restart_reason = 'quiet'"],
    ['the saved termination is not readable', "INSERT INTO run_state (run_id, termination) SELECT run_id, 'half' FROM run_attempts WHERE true ON CONFLICT(run_id) DO UPDATE SET termination = 'half'"],
  ];
  for (const [label, sql] of spoiled) {
    const db = savedUpTo(run, 1, length);
    db.exec(sql);
    assert.equal(rebuildSaved(db, run).kind, 'unresolved', label);
  }
  const db = savedUpTo(run, 1, length);
  assert.deepEqual(readRunFact(db, runId, 'approvedFingerprint'), { known: true, value: null }, 'saved as none');
  assert.equal(readRunFact(db, runId, 'docsGap').known, false, 'not a docs run, so nothing was saved');
});

test('BULLPEN-525: a stopped run rebuilds as stopped with its saved decision, and a shutdown saves no decision', async () => {
  const cases: [string, FakeOptions, number][] = [
    ['stopped in the first attempt', { fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000 }, 1],
    ['stopped in the second attempt', { fixtures: ['stream-error.jsonl', 'stream-ok.jsonl'], results: [undefined, DONE_RESULT], delayMs: [0, 5_000] }, 2],
  ];
  for (const [label, options, attempts] of cases) {
    const h = makeHarness(options);
    const runId = (await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH })).runId ?? '';
    await waitFor(() => h.spawns.length === attempts && h.sup.runActivity()[0]?.ending === false);
    await h.sup.stop(runId, 'Kevin said so');
    const first = attempts === 2 ? [fixtureRecords('stream-error.jsonl', 0)] : [];
    const run: RecordedRun = { h, runId, records: [...first, fixtureRecords('stream-ok.jsonl', 143)] };
    for (const keepDecision of [true, false]) {
      const rebuilt = rebuildSaved(savedUpTo(run, attempts, run.records.at(-1)?.length ?? 0, keepDecision), run);
      assert.deepEqual(rebuilt.kind === 'coordinator_decided' && asSaved(rebuilt.decision), { kind: 'stopped', reason: 'Kevin said so', byKevin: true }, `${label}, decision saved: ${keepDecision}`);
    }
  }
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000 });
  const runId = await dispatchRunning(h);
  await h.sup.stop(runId, 'shutdown');
  assert.equal(readRunFact(h.db, runId, 'coordinatorDecision').known, false);
  assert.equal(readRunState(h.db, runId).attempts[0]?.result, undefined);
});

test('BULLPEN-525: a rebuild stays unresolved when a saved value the delivery needs, or a saved attempt, is missing or damaged', async () => {
  const pr = prHarness();
  const docs = makeHarness({ overpourKind: 'docs', overpourDeploy: { kind: 'none' }, fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult: mainListing([MAIN_BEFORE]) });
  const cases: [Harness, Partial<ProjectConfig>, string[]][] = [
    [pr, { deliveryMode: 'pr' }, ['prBefore']],
    [docs, { kind: 'docs' }, ['docsRefsBefore', 'docsGap']],
  ];
  for (const [h, project, names] of cases) {
    const run: RecordedRun = { h, runId: await dispatchAndWait(h), records: [fixtureRecords('stream-ok.jsonl', 0)], project };
    const length = run.records[0]?.length ?? 0;
    assert.equal(rebuildSaved(savedUpTo(run, 1, length, true), run).kind, 'coordinator_decided');
    for (const sql of names.flatMap(spoilingFact)) assert.equal(rebuildSpoiled(run, sql).kind, 'unresolved', sql);
  }
});

function savedAfterFirstAttempt(run: RecordedRun): Rebuilt {
  return rebuildSaved(savedUpTo(run, 1, run.records[0]?.length ?? 0), run);
}

test('BULLPEN-525: an unfinished run rebuilds with what its next attempt needs, and a damaged decision or approval leaves it unresolved', async () => {
  const failed = makeHarness({ fixtures: ['stream-error.jsonl', 'stream-ok.jsonl'], results: [undefined, DONE_RESULT] });
  const failedRun: RecordedRun = { h: failed, runId: await dispatchAndWait(failed), records: [fixtureRecords('stream-error.jsonl', 0)] };
  const afterError = savedAfterFirstAttempt(failedRun);
  assert.ok(afterError.kind === 'pending');
  assert.deepEqual([afterError.pass, afterError.passAttempt, afterError.modelRetryNote], [1, 2, undefined]);
  assert.match(afterError.lastError, /Reached max turns/);
  assert.deepEqual(afterError.approvedFingerprint, { known: true, value: null });

  const blocked = makeHarness({ fixture: 'stream-ok.jsonl', ...CHEAPER, results: [STUCK_RESULT, DONE_RESULT] });
  const blockedRun: RecordedRun = { h: blocked, runId: await dispatchAndWait(blocked), records: [fixtureRecords('stream-ok.jsonl', 0)] };
  const beforeOpus = savedAfterFirstAttempt(blockedRun);
  assert.ok(beforeOpus.kind === 'pending');
  assert.deepEqual([beforeOpus.pass, beforeOpus.passAttempt, beforeOpus.modelRetryNote], [2, 1, STUCK_RESULT.blocker_reason]);

  const held = `INSERT INTO run_facts (run_id, name, value) SELECT run_id, 'coordinatorDecision', '{"kind":"blocked","reason":"held"}' FROM run_facts WHERE name = 'selfStart'`;
  const cases: [string, string, string][] = [
    ['a run held before any attempt', held, 'coordinator_decided'],
    ['its decision cannot be read', `${held}; UPDATE run_facts SET value = '{' WHERE name = 'coordinatorDecision'`, 'unresolved'],
    ['no decision yet', 'SELECT 1', 'pending'],
    ['the approval was never saved', "DELETE FROM run_facts WHERE name = 'approvedFingerprint'", 'unresolved'],
    ['the self start cannot be read', "UPDATE run_facts SET value = '{' WHERE name = 'selfStart'", 'unresolved'],
    ['the deadline was never saved', 'UPDATE run_state SET deadline_at = NULL', 'unresolved'],
    ['the deadline cannot be read', "UPDATE run_state SET deadline_at = 'half'", 'unresolved'],
  ];
  for (const [label, sql, kind] of cases) {
    const db = savedUpTo(failedRun, 0, 0);
    db.exec(sql);
    assert.equal(rebuildSaved(db, failedRun).kind, kind, label);
  }
});

test('BULLPEN-525: an unfinished run rebuilds from any point with its deadline, each queued message once and the restart note its next attempt has not seen', async () => {
  const h = makeHarness({ fixtures: ['stream-ok.jsonl', 'stream-error.jsonl', 'stream-ok.jsonl'], results: [undefined, undefined, DONE_RESULT], delayMs: [5_000, 0, 0] });
  const runId = await dispatchRunning(h);
  await h.sup.message(runId, 'use the timer');
  await h.sup.message(runId, 'then the kettle');
  assert.equal(h.sup.restartAttempt(runId, 'no output'), true);
  await h.sup.whenIdle(runId);
  const records = [fixtureRecords('stream-ok.jsonl', 143), fixtureRecords('stream-error.jsonl', 0)];
  const deadlineAt = new Date(readRunState(h.db, runId).deadlineAt ?? '');
  const needsOf = (rebuilt: Rebuilt): unknown => rebuilt.kind === 'pending' && [rebuilt.deadlineAt, rebuilt.messages, rebuilt.restartNote, rebuilt.passAttempt];
  const expected: [number, string | undefined, number][] = [[1, 'no output', 1], [2, undefined, 2]];
  for (const [attempt, restartNote, passAttempt] of expected) {
    const run: RecordedRun = { h, runId, records: records.slice(0, attempt) };
    const length = run.records.at(-1)?.length ?? 0;
    for (let stoppedAfter = 0; stoppedAfter <= length; stoppedAfter += 1) {
      const db = savedUpTo(run, attempt, stoppedAfter);
      rebuildSaved(db, run);
      saveRecords(db, run, attempt, length);
      db.prepare('UPDATE run_attempts SET result = ? WHERE attempt = ?').run(h.db.prepare('SELECT result FROM run_attempts WHERE attempt = ?').get(attempt)?.['result'] ?? null, attempt);
      assert.deepEqual(needsOf(rebuildSaved(db, run)), [deadlineAt, ['use the timer', 'then the kettle'], restartNote, passAttempt], `attempt ${attempt} stopped after record ${stoppedAfter}`);
    }
  }
});

test('BULLPEN-525: a rebuild reports why the attempts failed, a saved stop, and a proposal already filed', async () => {
  const crashed = makeHarness({ fixture: 'stream-error.jsonl', exit: 1 });
  const crashedRun: RecordedRun = { h: crashed, runId: await dispatchAndWait(crashed), records: [fixtureRecords('stream-error.jsonl', 1), fixtureRecords('stream-error.jsonl', 1)] };
  const db = savedUpTo(crashedRun, 2, crashedRun.records[1]?.length ?? 0);
  const rebuilt = rebuildSaved(db, crashedRun);
  assert.deepEqual(rebuilt.kind === 'coordinator_decided' && rebuilt.resultFailure, { kind: 'crash' });
  db.prepare("INSERT INTO run_state (run_id, termination) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET termination = excluded.termination").run(crashedRun.runId, '{"kind":"stopped","reason":"late"}');
  db.exec("DELETE FROM agent_run_records WHERE run_id = 'agent-2'");
  const unresolved = rebuildSaved(db, crashedRun);
  assert.deepEqual([unresolved.kind, unresolved.savedStop], ['unresolved', { kind: 'stopped', reason: 'late' }]);

  const filed = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...BLOCKED_RESULT, proposal: PROPOSAL } });
  const filedRun = await dispatchAndWait(filed);
  assert.deepEqual(readRunFact(filed.db, filedRun, 'proposalTaken'), { known: true, value: true });
});

test('BULLPEN-525: a run saves the refs it started from, and a damaged one reads as unknown', async () => {
  const live = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult: mainListing([MAIN_BEFORE]) });
  const liveRun = await dispatchAndWait(live);
  assert.deepEqual(readRunFact(live.db, liveRun, 'liveBase'), { known: true, value: MAIN_BEFORE });
  const pr = prHarness();
  const prRun = await dispatchAndWait(pr);
  assert.deepEqual(readRunFact(pr.db, prRun, 'prBefore'), { known: true, value: MAIN_BEFORE });
  pr.db.exec(`UPDATE run_facts SET value = '"[redacted]"' WHERE name = 'prBefore'`);
  assert.equal(readRunFact(pr.db, prRun, 'prBefore').known, false);

  const docs = makeHarness({ overpourKind: 'docs', overpourDeploy: { kind: 'none' }, fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult: mainListing([MAIN_BEFORE]) });
  const docsRun = await dispatchAndWait(docs);
  assert.deepEqual(readRunFact(docs.db, docsRun, 'docsRefsBefore'), { known: true, value: [['HEAD', MAIN_BEFORE], ['refs/heads/main', MAIN_BEFORE]] });
  assert.deepEqual(readRunFact(docs.db, docsRun, 'docsGap'), { known: true, value: null }, 'saved as none');
});

test('BULLPEN-525: saved results are redacted, a stopped run rebuilds as stopped, and failing to save them never changes the run', async () => {
  const secret = SECRETS['github-token'] ?? '';
  const redacted = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...STUCK_RESULT, blocker_reason: `token ${secret} refused` } });
  const redactedRun = await dispatchAndWait(redacted);
  const stored = JSON.stringify([redacted.db.prepare('SELECT * FROM run_attempts').all(), redacted.db.prepare('SELECT * FROM run_facts').all()]);
  assert.equal(stored.includes(secret), false);
  assert.equal(readRunState(redacted.db, redactedRun).attempts.length > 0, true);

  const failing = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  failing.db.exec("CREATE TRIGGER no_facts BEFORE INSERT ON run_facts BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  failing.db.exec("CREATE TRIGGER no_results BEFORE UPDATE OF result ON run_attempts BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const failingRun = await dispatchAndWait(failing);
  assert.equal(failing.runRow(failingRun)?.['status'], 'done');
  assert.ok(failing.events().some((event) => event.kind === 'warn' && event.payload['stage'] === 'run_state'));
});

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

function deploySweep(h: Harness, ticket: { labels?: string[]; status?: string; action?: string; projectId?: string; fails?: 'refused' | 'lost response' } = {}): { patches: Record<string, unknown>[]; comments: string[]; run: (minutesLater: number) => Promise<string[]> } {
  const patches: Record<string, unknown>[] = [];
  const comments: string[] = [];
  const workbench: DeployRetryDeps['workbench'] = {
    getTicketState: async (id) => ({
      ticket: { id, projectId: ticket.projectId ?? 'pour', title: 'Add pour timer', description: 'Timer', acceptance: 'Counts', status: ticket.status ?? 'blocked', priority: 2, version: 4, createdBy: 'bullpen-leon', labels: ticket.labels ?? [] },
      blocker: { cause: 'external_system', reason: 'r', resolutionOwner: 'agent', resolutionAction: ticket.action ?? DEPLOY_RETRY_ACTION },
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
  const projects = [{ name: 'overpour', workbenchProject: ticket.projectId ?? 'pour', deploy: { kind: 'keg' as const, kegService: 'overpour', deployCommand: ['keg', 'deploy'] } }] as unknown as DeployRetryDeps['projects'];
  const run = (minutesLater: number): Promise<string[]> => retryPendingDeploys({ db: h.db, redactor: new Redactor(), now: () => new Date(Date.now() + minutesLater * 60_000), projects, isBarred: (project, state) => isBarredFromRedeploy(project, state, projects), workbench });
  return { patches, comments, run };
}

const lastPatch = (h: Harness): Record<string, unknown> => h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as Record<string, unknown>;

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

test('BULLPEN-670: a container run stopped before the restart stays blocked when it left no commits, and never loses commits it left', async (t) => {
  for (const leavesCommits of [false, true]) {
    const { h, bundle, commit, git, exit } = await restartedWork(t);
    saveStop(h, JSON.stringify({ kind: 'stopped', reason: 'Kevin said so' }));
    exit(leavesCommits ? { bundle } : {});
    await h.sup.reconcileOnStartup();
    if (leavesCommits) assert.equal(await git(['rev-parse', 'bullpen-saved/POUR-3-old-run']), commit);
    else assert.match(blockerWrites(h), /Run stopped: Kevin said so/);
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
