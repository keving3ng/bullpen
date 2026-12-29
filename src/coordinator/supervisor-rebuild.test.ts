import { applyModelSettings } from '../model-roles.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRunState } from '../store/run-state.js';
import type { ProjectConfig } from '../config.js';
import { readRunFact } from './run-facts.js';
import type { Rebuilt } from './run-rebuild.js';
import { TICKET_ID, QUEUE_DISPATCH, SECRETS, DONE_RESULT, makeHarness, dispatchAndWait, waitFor, MAIN_BEFORE, mainListing, prHarness, dispatchRunning, PROPOSAL, BLOCKED_RESULT, STUCK_RESULT, CHEAPER, fixtureRecords, savedUpTo, saveRecords, rebuildSaved, asSaved } from './supervisor-harness.test.js';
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
