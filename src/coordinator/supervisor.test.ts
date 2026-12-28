import { test } from 'node:test';
import { openHandoffs } from '../store/handoffs.js';
import { HANDOFF_ACTION } from '../kevin-hold.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { ticketSummary } from '../store/ticket-summaries.js';
import { listRecentWriteups } from '../store/writeups.js';
import { noteOwnVersion, ownVersion } from '../store/ticket-versions.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { ASSUMPTIONS_HEADING } from './assumption-check.js';
import { PRIOR_EFFECTS_HEADING } from './prior-effects.js';
import type { LiveCheckOutcome } from './live-check.js';
import { TICKET_ID, QUEUE_DISPATCH, CEILING_OF_THREE, CLAIM_TOKEN, DONE_RESULT, makeTicket, kills, PROTOTYPE_USER, prototypeHarness, SELF_DEPLOY_PROJECT_DEPLOY, makeHarness, dispatchAndWait, kinds, writes, COORD_USER, waitFor, selfDeployView, succeededView, recordFor, patchOf, finalTicketWrite, HAIKU_BLOCKED } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';

test('a prototype runs as its own user, with its own clones, tool cache and memory, and never beside another run', async () => {
  const h = prototypeHarness({ delayMs: 300, runLimits: CEILING_OF_THREE });
  const first = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(first.ok, true);
  const other = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(other, { ok: false, reason: 'guarded_run_exclusive' });
  await h.sup.whenIdle(first.runId ?? '');
  assert.ok(h.spawns[0]?.cwd.includes(`${sep}proto-repos${sep}`), h.spawns[0]?.cwd);
  assert.deepEqual(h.spawns[0]?.user, PROTOTYPE_USER);
  assert.ok(h.spawns[0]?.env['BULLPEN_MEMORY_SHARED']?.endsWith('proto-shared'));
  assert.equal(h.spawns[0]?.env['GITHUB_TOKEN'], undefined);
  assert.equal(h.gitCalls.length, 0, 'no git as coord');
  assert.ok(h.prototypeGitCalls.every((c) => !c.cwd.includes(`${sep}repos${sep}`)));
  assert.ok(kills(h.prototypeExecCalls) >= 2 && kills(h.execCalls) >= 1, 'every coordinator user is cleared before and after');
});

test('a prototype never runs without its own user', async () => {
  const h = prototypeHarness({ prototypeCoordUser: undefined });
  const result = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(result, { ok: false, reason: 'prototype_user_missing' });
  assert.equal(h.spawns.length, 0);
});

test('BULLPEN-701: a run records one run_context event from its stream lines, with figures it lacks as unknown', async () => {
  const unknown = { inputTokens: 'unknown', cacheWriteTokens: 'unknown', cacheReadTokens: 'unknown' };
  const cases: [string, object][] = [
    ['stream-first-call.jsonl', { tools: ['Bash', 'Artifact'], inputTokens: 7, cacheWriteTokens: 40_000, cacheReadTokens: 0 }],
    ['stream-ok.jsonl', { tools: 'unknown', ...unknown }],
  ];
  for (const [fixture, expected] of cases) {
    const h = makeHarness({ fixture, result: DONE_RESULT });
    const runId = await dispatchAndWait(h);
    assert.deepEqual(h.events().filter((event) => event.kind === 'run_context').map((event) => event.payload), [{ runId, ...expected }], fixture);
  }
});

test('happy path → ticket done with evidence, events run_start…done…run_end (BULLPEN-50, BULLPEN-188, BULLPEN-173, BULLPEN-163)', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const runId = await dispatchAndWait(h);
  const k = kinds(h.events());
  assert.equal(k[0], 'dispatch');
  assert.equal(k[1], 'run_start');
  for (const kind of ['test', 'commit', 'push', 'deploy', 'subagent_start', 'subagent_stop']) assert.ok(k.includes(kind), kind);
  assert.equal(k.at(-2), 'done');
  assert.equal(k.at(-1), 'run_end');
  assert.equal(h.events().at(-2)?.payload['title'], 'Add pour timer');
  const update = h.wbCalls.find((c) => c.method === 'updateTicket');
  assert.ok(update);
  const [id, version, patch, token] = update.args as [string, number, Record<string, unknown>, string];
  assert.equal(id, TICKET_ID);
  assert.equal(version, 5);
  assert.equal(token, CLAIM_TOKEN);
  assert.equal(patch['status'], 'done');
  assert.ok(String(patch['result']).includes('Added the pour timer'));
  assert.ok(String(patch['result']).includes('rel-42'));
  assert.equal(
    h.wbCalls.every((c) => c.agent === `bullpen-coord-overpour-${TICKET_ID}`),
    true,
  );
  assert.deepEqual([h.wbCalls.find((c) => c.method === 'claim')?.args, h.wbCalls.find((c) => c.method === 'heartbeat')?.args], [[TICKET_ID, 120], [TICKET_ID, CLAIM_TOKEN]]);
  const row = h.runRow(runId);
  assert.equal(row?.['status'], 'done');
  assert.equal(row?.['outcome'], 'done');
  assert.equal(existsSync(join(h.dataDir, 'repos', `overpour--${TICKET_ID}`)), false);
  const spawned = h.spawns[0];
  assert.ok(spawned);
  assert.equal(spawned.cwd, join(h.dataDir, 'repos', `overpour--${TICKET_ID}`, 'overpour'));
  assert.deepEqual(spawned.args.slice(0, 1), ['-p']);
  assert.match(spawned.args[1] ?? '', /## Time and limits\n- Now: Tue 1 Dec 2026, 07:00 \(America\/Toronto\)\. Bullpen stops this run at Tue 1 Dec 2026, 07:01 \(America\/Toronto\), 1 min from now.*\n- One command may run at most 45 min\.\n- Use the time you have/, 'BULLPEN-180: the real deadline (1 min maxRunMs) and command limit');
  assert.doesNotMatch(spawned.args[1] ?? '', /may spend at most/, 'a subscription run has no spend limit to show');
  assert.deepEqual(spawned.args.slice(2), [
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    '--model',
    'claude-opus-5-6',
    '--effort', 'medium',
    '--fallback-model', 'claude-opus-5-5',
    '--strict-mcp-config',
    '--settings',
    '{"fastMode":false}',
  ]);
  assert.deepEqual(h.sup.activeRuns(), []);
});

test('BULLPEN-90: a Keg or push done is written only after a passing live check; a failed or missing check blocks it, a `none` project is never checked', async () => {
  const failed: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: the checker found the live release does not meet the ticket: not_met: Counts', cause: 'verification' };
  const keg = undefined;
  const cases: Array<[string, FakeOptions, string, number]> = [
    ['keg, pass', { overpourDeploy: keg }, 'done', 1],
    ['push, pass', { overpourDeploy: { kind: 'push' } }, 'done', 1],
    ['keg, broken change caught', { liveCheck: failed }, 'blocked', 1],
    ['keg, no checker configured', { liveCheck: null }, 'blocked', 0],
    ['none project', { overpourDeploy: { kind: 'none' } }, 'done', 0],
  ];
  for (const [label, options, status, checks] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ...options });
    await dispatchAndWait(h);
    const patch = (h.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] ?? {}) as Record<string, unknown>;
    assert.equal(patch['status'], status, label);
    assert.equal(h.liveChecks.length, checks, label);
    if (status === 'blocked') {
      const blocker = patch['blocker'] as Record<string, unknown>;
      assert.equal(blocker['cause'], 'verification', label);
      assert.match(String(blocker['reason']), /^Independent live check: /, label);
    } else if (checks > 0) {
      assert.match(String(patch['result']), /Independent live check: passed\./, label);
    }
  }
  const commit = 'c'.repeat(40);
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit } } });
  await dispatchAndWait(h);
  const checked = h.liveChecks[0];
  assert.deepEqual(checked?.ticket, { id: TICKET_ID, title: 'Add pour timer', description: 'Timer', acceptance: 'Counts' });
  assert.equal(checked?.commit, commit);
  assert.equal(checked?.releaseVerified, false);
  assert.equal(checked?.plainLine, 'Add pour timer');
});

test('release fix: with the live check off (the default) a finished ticket completes as before it, and the check is never asked', async () => {
  const wouldBlock: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: blocked', cause: 'verification' };
  const off: FakeOptions = { fixture: 'stream-ok.jsonl', result: DONE_RESULT, liveCheck: wouldBlock, liveCheckOff: true };
  const self: FakeOptions = { ...off, overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY, missingSecrets: ['keg-token-bullpen'], selfDeployRecord: recordFor(TICKET_ID) };
  const cases: Array<[string, FakeOptions]> = [
    ['keg app', off],
    ['push project', { ...off, overpourDeploy: { kind: 'push' } }],
    ['bullpen itself', { ...self, selfDeployViews: [succeededView(TICKET_ID)] }],
    ['bullpen, finished later by Keg', { ...self, selfDeployViews: [selfDeployView('watching', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)] }],
    ['prototype', { ...off, overpourPrototype: 'films', coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER }],
  ];
  for (const [label, options] of cases) {
    const h = makeHarness(options);
    await dispatchAndWait(h);
    await h.sup.recheckSelfDeploys();
    assert.equal(patchOf(h)?.['status'], 'done', label);
    assert.doesNotMatch(String(patchOf(h)?.['result']), /live check/i, label);
    assert.equal(h.liveChecks.length, 0, label);
    assert.equal(h.gitCalls.some((call) => call.args[0] === 'ls-remote'), false, `${label}: no read of main for a baseline`);
    assert.match(h.spawns[0]?.args.join(' ') ?? '', /"<sha pushed to main>"/, `${label}: the prompt from before the check`);
  }
});

test('refuses without directive and logs refused', async () => {
  const h = makeHarness({});
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: undefined, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'no_directive' });
  const refused = h.events().find((e) => e.kind === 'refused');
  assert.equal(refused?.payload['reason'], 'no_directive');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
  assert.equal(h.wbCalls.length, 0);
});

test('with a run ceiling of three, two starts of the same ticket in one beat start it once, in every repo', async () => {
  for (const project of ['overpour', 'second']) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, runLimits: CEILING_OF_THREE });
    const results = await Promise.all([0, 1].map(() => h.sup.dispatch({ project, ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH })));
    assert.deepEqual(results.map((result) => result.ok).sort(), [false, true], project);
    assert.deepEqual(results.find((result) => !result.ok), { ok: false, reason: 'ticket_running' }, project);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE ticket = ?').get(TICKET_ID)?.['n'], 1, project);
    for (const result of results) await h.sup.whenIdle(result.runId ?? '');
    assert.equal(h.spawns.length, 1, project);
  }
});

test('with a run ceiling of three, a restart of a ticket in the middle of its run is refused, and another ticket in the same repo still starts', async () => {
  for (const project of ['overpour', 'second']) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 400, runLimits: CEILING_OF_THREE });
    const first = await h.sup.dispatch({ project, ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(first.ok, true, project);
    await waitFor(() => h.spawns.length === 1);
    const restart = await h.sup.dispatch({ project, ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.deepEqual(restart, { ok: false, reason: 'ticket_running' }, project);
    const other = await h.sup.dispatch({ project, ticket: 'POUR-8', directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(other.ok, true, project);
    for (const result of [first, other]) await h.sup.whenIdle(result.runId ?? '');
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE ticket = ?').get(TICKET_ID)?.['n'], 1, project);
  }
});

test('second dispatch same repo → repo_busy', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const first = h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const second = h.sup.dispatch({ project: 'overpour', ticket: 'POUR-8', directiveId: 0, ...QUEUE_DISPATCH });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.deepEqual(b, { ok: false, reason: 'repo_busy' });
  const active = h.sup.activeRuns();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.ticket, TICKET_ID);
  assert.equal(active[0]?.status, 'running');
  await h.sup.whenIdle(a.runId ?? '');
});

test('BULLPEN-418: "coordinator produced no valid result" is one blocked failure naming why, and the ticket is not sent back to start', async () => {
  const cases: [string, FakeOptions, string][] = [
    ['missing', { fixture: 'stream-ok.jsonl' }, 'no result file was written'],
    ['not JSON', { fixture: 'stream-ok.jsonl', rawResult: '{not json' }, 'the result file is not readable JSON'],
    ['off-schema', { fixture: 'stream-ok.jsonl', result: { status: 'blocked', blocker_reason: 'no summary or evidence' } }, 'the result does not match the schema (summary: invalid_type)'],
    ['done without release', { fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, evidence: { commit: 'abc123' } } }, 'a done result without evidence.release_id and evidence.health'],
  ];
  for (const [name, options, problem] of cases) {
    const h = makeHarness(options);
    const runId = await dispatchAndWait(h);
    const reason = `coordinator produced no valid result: ${problem}`;
    const blocks = h.wbCalls.filter((c) => c.method === 'updateTicket').map((c) => c.args[2] as Record<string, unknown>);
    assert.deepEqual(blocks.map((patch) => [patch['status'], patch['blocker']]), [['blocked', { cause: 'verification', reason, resolution: { owner: 'agent', action: 'Leon reviews' } }]], name);
    assert.equal(h.wbCalls.some((c) => c.method === 'release'), false, `${name}: never released back to Ready`);
    assert.deepEqual(h.events().filter((e) => ['dispatch', 'blocked'].includes(e.kind)).map((e) => [e.kind, e.payload['reason']]), [['dispatch', undefined], ['blocked', reason]], `${name}: one start, one named failure`);
    assert.deepEqual([h.runRow(runId)?.['status'], h.runRow(runId)?.['reason']], ['blocked', reason], name);
  }
});

test('BULLPEN-54: a dispatch that reads a version past Bullpen\'s own last write logs reset; the run end notes the version', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl' });
  noteOwnVersion(h.db, TICKET_ID, 3, new Date());
  await dispatchAndWait(h);
  const dispatch = h.events().find((e) => e.kind === 'dispatch');
  assert.equal(dispatch?.payload['version'], 5);
  assert.equal(dispatch?.payload['reset'], true);
  assert.equal(ownVersion(h.db, TICKET_ID), 5);
});

test('BULLPEN-282: the dispatch event snapshots what the start rests on: Kevin\'s own start or the Ready queue', async () => {
  for (const [autonomous, basis] of [[false, 'kevin'], [true, 'queue']] as const) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
    await dispatchAndWait(h, autonomous);
    assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['basis'], basis, `autonomous ${autonomous}`);
  }
});

test('blocked result → ticket blocked with the coordinator reason (BULLPEN-80, BULLPEN-54)', async () => {
  const h = makeHarness({
    fixture: 'stream-ok.jsonl',
    result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail on main', plain: { what: 'The pour timer shows seconds (POUR-1)', why: 'To make pours repeatable.' } },
  });
  const runId = await dispatchAndWait(h);
  const patch = h.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>;
  assert.equal((patch['blocker'] as Record<string, unknown>)['reason'], 'tests fail on main');
  assert.deepEqual(ticketSummary(h.db, TICKET_ID), { what: 'The pour timer shows seconds', why: 'to make pours repeatable' });
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['version'], 5);
  assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['reset'], false);
});

test('BULLPEN-125: a finished run stores its write-up for Kevin; without one the plain summary stands in; a blocked run stores none', async () => {
  const written = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, writeup: { text: 'Pours now show a timer. Baristas can time them (src/pour.ts).', link: 'https://pour.example.com/' } } });
  await dispatchAndWait(written);
  assert.deepEqual(listRecentWriteups(written.db, 10).map(({ text, link }) => ({ text, link })), [{ text: 'Pours now show a timer. Baristas can time them (a file).', link: 'https://pour.example.com/' }]);
  const fallback = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, plain: { what: 'Pours show a timer', why: 'so baristas can time them' } } });
  await dispatchAndWait(fallback);
  assert.equal(listRecentWriteups(fallback.db, 10)[0]?.text, 'Pours show a timer, so baristas can time them.');
  const blocked = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail', writeup: { text: 'Nothing shipped.' } } });
  await dispatchAndWait(blocked);
  assert.deepEqual(listRecentWriteups(blocked.db, 10), []);
});

test('BULLPEN-176: a run hands its ticket to Kevin\'s laptop agent under its own claim; when the label is refused it blocks as usual, steps and all', async () => {
  const result = { status: 'blocked', summary: 'Needs code', evidence: {}, blocker_reason: 'this project takes documents only', blocker_cause: 'user_input', user_action: '1. Edit the script', handoff: { why: 'code in a docs-only project', done: ['Notes on main'] } };
  const patchesOf = (h: Harness): unknown[] => h.wbCalls.filter((c) => c.method === 'updateTicket').map((c) => [c.args[2], c.args[3]]);
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result });
  await dispatchAndWait(h);
  const [labelled, parked] = patchesOf(h) as [unknown[], [{ blocker: Record<string, unknown> }, string]];
  assert.deepEqual(labelled, [{ labels: ['handoff:foreground'] }, CLAIM_TOKEN]);
  const { check_after: checkAfter, ...handedOff } = parked[0].blocker;
  assert.equal(typeof checkAfter, 'number', 'the park is the agent\'s, so Workbench accepts it, and it does not expire in a day');
  assert.deepEqual(handedOff, { cause: 'verification', reason: 'this project takes documents only', resolution: { owner: 'agent', action: HANDOFF_ACTION } });
  assert.match(openHandoffs(h.db)[0]?.brief ?? '', /<untrusted source="coordinator">- Notes on main\n- Steps the run listed: 1\. Edit the script<\/untrusted>/);
  const refused = makeHarness({ fixture: 'stream-ok.jsonl', result, updateErrors: [422] });
  await dispatchAndWait(refused);
  const [patch] = patchesOf(refused).at(-1) as [Record<string, unknown>];
  assert.deepEqual(patch['blocker'], { cause: 'verification', reason: 'this project takes documents only\n\nSteps for Kevin:\n1. Edit the script', resolution: { owner: 'agent', action: 'Leon reviews' } });
  assert.deepEqual(openHandoffs(refused.db), []);
  const waiting = makeHarness({ fixture: 'stream-ok.jsonl', result: { ...result, user_action: undefined, blocker_cause: 'dependency' } });
  await dispatchAndWait(waiting);
  assert.deepEqual(openHandoffs(waiting.db), [], 'work that waits for a release is never handed off');
});

test('blocker_cause counts only for the self-deploy project; elsewhere the cause is verification (BULLPEN-50, BULLPEN-163, BULLPEN-80)', async () => {
  const waiting = makeHarness({
    overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY,
    missingSecrets: ['keg-token-bullpen'],
    fixture: 'stream-ok.jsonl',
    result: { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'needs Kevin', blocker_cause: 'user_input' },
  });
  await dispatchAndWait(waiting);
  const waitingPatch = waiting.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>;
  assert.equal((waitingPatch['blocker'] as Record<string, unknown>)['cause'], 'user_input');
  const waitingEvent = waiting.events().find((e) => e.kind === 'blocked');
  assert.equal(waitingEvent?.payload['cause'], 'user_input');
  assert.equal(waitingEvent?.payload['title'], 'Add pour timer');
  for (const cause of ['user_input', 'resource']) {
    const other = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail', blocker_cause: cause } });
    await dispatchAndWait(other);
    const patch = other.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>;
    assert.equal((patch['blocker'] as Record<string, unknown>)['cause'], 'verification', cause);
    assert.equal('cause' in (other.events().find((e) => e.kind === 'blocked')?.payload ?? { cause: 'missing event' }), false, cause);
  }
  const selfCases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [{ blocker_cause: 'dependency' }, { cause: 'dependency', resolution: { owner: 'agent', action: 'ships with next self-deploy' } }],
    [{ blocker_cause: 'verification', user_action: '1. Tap Approve\n2. Reply done' }, { cause: 'user_input', resolution: { owner: 'user', action: 'Waits for Kevin to say what happens next' } }],
  ];
  for (const [extra, expected] of selfCases) {
    const self = makeHarness({ overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY, missingSecrets: ['keg-token-bullpen'], fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'merged', ...extra } });
    await dispatchAndWait(self);
    const blocker = (self.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>)['blocker'] as Record<string, unknown>;
    assert.deepEqual({ cause: blocker['cause'], resolution: blocker['resolution'] }, expected, JSON.stringify(extra));
  }
  const elsewhere = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'needs a DNS record', user_action: '1. Add the record' } });
  await dispatchAndWait(elsewhere);
  const elsewhereBlocker = (elsewhere.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>)['blocker'] as Record<string, unknown>;
  assert.equal(elsewhereBlocker['cause'], 'verification');
  assert.equal(elsewhereBlocker['reason'], 'needs a DNS record\n\nSteps for Kevin:\n1. Add the record');
  const plain = makeHarness({ fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail', plain: 'not an object' } });
  await dispatchAndWait(plain);
  const plainPatch = plain.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>;
  assert.equal((plainPatch['blocker'] as Record<string, unknown>)['cause'], 'verification');
  assert.equal((plainPatch['blocker'] as Record<string, unknown>)['reason'], 'tests fail');
  assert.equal(ticketSummary(plain.db, TICKET_ID), undefined);
});

test('BULLPEN-394: after a result line, an attempt whose stdout ends in an error keeps only a complete, valid result it wrote itself', async () => {
  const resultFileName = 'result.json';
  const cases: [string, FakeOptions, number, string][] = [
    ['complete result: kept, not run again', { fixture: 'stream-ok.jsonl', result: DONE_RESULT, exit: 1 }, 1, 'done'],
    ['partial result: retried', { fixture: 'stream-ok.jsonl', rawResult: JSON.stringify(DONE_RESULT).slice(0, 40), exit: 1 }, 2, 'blocked'],
    ['invalid result: retried', { fixture: 'stream-ok.jsonl', result: { status: 'finished', summary: '' }, exit: 1 }, 2, 'blocked'],
    ['result left by an earlier attempt: retried', {
      fixtures: ['stream-overflow-interrupted-usage.jsonl', 'stream-ok.jsonl'], results: [DONE_RESULT, undefined], exit: 1, failUnlinkFor: resultFileName,
    }, 2, 'blocked'],
  ];
  for (const [label, options, spawns, status] of cases) {
    const h = makeHarness(options);
    const runId = await dispatchAndWait(h);
    assert.equal(h.spawns.length, spawns, label);
    assert.equal(h.runRow(runId)?.['status'], status, label);
  }
});

test('BULLPEN-394: a failed event write while reading the coordinator\'s output does not end the run', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  h.db.exec("CREATE TRIGGER fail_tool_use BEFORE INSERT ON events WHEN NEW.kind = 'tool_use' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.ok(kinds(h.events()).includes('deploy'), 'the deploy event on the same line as the failed write is still recorded');
});

test('limit fixture → released, usage_pause with resetsAt', async () => {
  const h = makeHarness({ fixture: 'stream-limit.jsonl', exit: 1 });
  const runId = await dispatchAndWait(h);
  const release = h.wbCalls.find((c) => c.method === 'release');
  assert.equal(release?.args[1], CLAIM_TOKEN);
  assert.equal(
    h.wbCalls.some((c) => c.method === 'updateTicket'),
    false,
  );
  assert.equal(h.spawns.length, 1);
  assert.equal(h.events().find((e) => e.kind === 'usage_pause')?.payload['resetsAt'], 1796200000);
  assert.equal(h.runRow(runId)?.['status'], 'released');
});

test('BULLPEN-336: a stderr error does not fail the run: the coordinator finishes, the ticket is done, and stderr lost is recorded', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, stderrError: 'stderr broke' });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1, 'no retry: the attempt was not an error');
  assert.equal(h.runRow(runId)?.['outcome'], 'done');
  assert.equal(kinds(h.events()).at(-2), 'done');
  assert.ok(h.events().some((e) => e.kind === 'warn' && e.payload['stage'] === 'stderr_lost' && e.payload['message'] === 'stderr lost: stderr broke'));
});

test('error outcome retries once in the same worktree, then blocked', async () => {
  const h = makeHarness({ fixture: 'stream-error.jsonl', exit: 1 });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 2);
  assert.equal(h.spawns[0]?.cwd, h.spawns[1]?.cwd);
  assert.equal(h.wbCalls.filter((c) => c.method === 'claim').length, 1);
  const patch = h.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown>;
  assert.equal(patch['status'], 'blocked');
  assert.match(String((patch['blocker'] as Record<string, unknown>)['reason']), /Reached max turns/);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
});

test('BULLPEN-266: a run is held before any paid attempt only for a concrete blocker, and is told of uncertain matches', async () => {
  const similar = { ...makeTicket(), id: 'POUR-8', title: 'Add the pour timer to the brew page', createdAt: 1, claimActive: false, workType: 'planned', dependsOn: [], externalSource: false };
  const waits = { description: 'Depends on POUR-3.' };
  const open = { citedTickets: { 'POUR-3': { status: 'ready' } } };
  const cases: [string, FakeOptions, boolean, 'dependency' | 'verification' | undefined, RegExp | undefined][] = [
    ['open prerequisite', { ticketFields: waits, ...open }, true, 'dependency', undefined],
    ['cancelled prerequisite', { ticketFields: waits, citedTickets: { 'POUR-3': { status: 'cancelled' } } }, true, 'verification', undefined],
    ['prerequisite Workbench does not have', { ticketFields: waits, citedTickets: { 'POUR-3': new WorkbenchError('no such task', 404) } }, true, 'verification', undefined],
    ['prerequisite that could not be read', { ticketFields: waits, citedTickets: { 'POUR-3': new WorkbenchError('unreachable', 0) } }, true, undefined, undefined],
    ["Kevin's own start", { ticketFields: waits, ...open }, false, undefined, /open_prerequisite.*POUR-3 is still ready/],
    ['P0', { ticketFields: { ...waits, priority: 0 }, ...open }, true, undefined, undefined],
    ['possible duplicate', { ticketFields: { title: 'Add a pour timer to the brew page' }, openTickets: [similar] }, true, undefined, /duplicate \(uncertain\): open ticket POUR-8/],
    ['valid ticket', {}, true, undefined, undefined],
  ];
  for (const [name, options, autonomous, cause, told] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ...options });
    await dispatchAndWait(h, autonomous);
    const patch = finalTicketWrite(h)?.args[2] as Record<string, unknown>;
    assert.equal(h.spawns.length, cause === undefined ? 1 : 0, name);
    assert.equal(patch['status'], cause === undefined ? 'done' : 'blocked', name);
    if (cause !== undefined) assert.equal((patch['blocker'] as { cause: string }).cause, cause, name);
    assert.deepEqual(patch['depends_on'], cause === 'dependency' ? ['POUR-3'] : undefined, name);
    const prompt = h.spawns[0]?.args[1] ?? '';
    assert.equal(prompt.includes(ASSUMPTIONS_HEADING), told !== undefined, name);
    if (told !== undefined) assert.match(prompt, told, name);
    assert.ok(writes(h.wbCalls).every((call) => call.args[0] === TICKET_ID), `no other ticket is written: ${name}`);
    if (name === 'P0') assert.ok(!h.wbCalls.some((call) => call.method === 'listTasks' || call.args[0] === 'POUR-3'), 'a P0 waits for no Workbench read');
  }
});

test('BULLPEN-266: a ticket put back to Ready with the same text after a hold runs', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ticketFields: { description: 'Depends on POUR-3.' }, citedTickets: { 'POUR-3': { status: 'cancelled' } } });
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 0);
  h.db.prepare('UPDATE runs SET id = ?').run('earlier-run');
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1);
  assert.match(h.spawns[0]?.args[1] ?? '', /stale_decision.*POUR-3 was cancelled/);
});

test('BULLPEN-187: a retried attempt\'s prompt names the commit, pull request and Keg deploy the first attempt made, or says a source is unknown', async () => {
  const pushed = 'c'.repeat(40);
  const branchHead = `${'e'.repeat(40)}\trefs/heads/bullpen/${TICKET_ID}\n`;
  const ticketLog = (answer: { code: number; stdout: string }, branch = '') => (args: string[]) => {
    if (args[0] === 'ls-remote' && args[2] === `refs/heads/bullpen/${TICKET_ID}`) return { code: answer.code, stdout: branch };
    return args.some((arg) => arg.startsWith('--grep=')) ? answer : undefined;
  };
  const selfProject: FakeOptions = { overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY, missingSecrets: ['keg-token-bullpen'] };
  const selfDeploy: KegSelfDeployRow = { id: 'sd-187', state: 'pending_approval', ticket: TICKET_ID, commitSha: pushed, createdAtMs: 0, releaseId: null, watchResult: null, classification: null, approved: false, files: null, lines: null };
  const pull = 'https://github.com/keving3ng/overpour/pull/7';
  const cases: [string, FakeOptions, RegExp[] | 'unchanged'][] = [
    ['self-deploy project, nothing pushed, opened or deployed: the retry prompt is unchanged', { fixture: 'stream-error.jsonl', exit: 1, ...selfProject, openPulls: [], selfDeployList: [] }, 'unchanged'],
    ['error retry, self-deploy project: commit, PR and self-deploy named', {
      fixture: 'stream-error.jsonl', exit: 1, ...selfProject,
      gitResult: ticketLog({ code: 0, stdout: `${pushed}\x00Fix ${TICKET_ID}: timer\x00${'d'.repeat(40)}\x00BULLPEN-187: POUR-70 is another ticket\x00` }, branchHead), openPulls: [pull], selfDeployList: [selfDeploy, { ...selfDeploy, id: 'sd-other', ticket: 'POUR-8' }],
    }, [new RegExp(`main naming ${TICKET_ID} since this run began: ${pushed}; branch bullpen/${TICKET_ID} on the remote at e{40} `), new RegExp(`from bullpen/${TICKET_ID}: ${pull}`), /asked for: self-deploy sd-187 \(pending_approval, commit c{40}\)$/m]],
    ['Opus retry, other Keg project: the deploy command Bullpen saw', {
      fixture: 'stream-ok.jsonl', ticketFields: { implementationModel: 'haiku' }, results: [HAIKU_BLOCKED, DONE_RESULT], openPulls: [],
    }, [/since this run began: none/, /bullpen\/POUR-7: none/, /asked for: the deploy command ran 1 time /]],
    ['output cut short before a result: deploys unknown', { fixture: 'stream-overflow-interrupted-usage.jsonl', exit: 1, openPulls: [] }, [/asked for: unknown \(.*output ended early/]],
    ['other Keg project, no deploy command seen: unknown, since Keg is not read', { fixture: 'stream-error.jsonl', exit: 1, openPulls: [] }, [/asked for: unknown \(.*cannot list this project's Keg jobs/]],
    ['every source fails: unknown, never none', {
      fixture: 'stream-error.jsonl', exit: 1, ...selfProject,
      gitResult: ticketLog({ code: 128, stdout: '' }), openPulls: new Error('GitHub HTTP 502 for /repos/keving3ng/overpour/pulls'), selfDeployList: new Error('keg unavailable'),
    }, [/since this run began: unknown \(.*git log of main failed/, /bullpen\/POUR-7: unknown \(.*GitHub HTTP 502/, /asked for: unknown \(.*keg unavailable/]],
  ];
  for (const [name, options, expected] of cases) {
    const h = makeHarness(options);
    await dispatchAndWait(h);
    assert.equal(h.spawns.length, 2, name);
    assert.ok(!(h.spawns[0]?.args[1] ?? '').includes(PRIOR_EFFECTS_HEADING), `the first attempt has nothing to be told: ${name}`);
    const retry = h.spawns[1]?.args[1] ?? '';
    assert.ok(expected === 'unchanged' ? retry === h.spawns[0]?.args[1] : retry.includes(PRIOR_EFFECTS_HEADING), name);
    for (const pattern of expected === 'unchanged' ? [] : expected) assert.match(retry, pattern, name);
  }
});

test('heartbeat 409 kills the process, outcome lost_claim, no further Workbench writes', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 10_000, heartbeatError: 409, heartbeatMs: 20, heartbeatDelayMs: 200 });
  const started = Date.now();
  const runId = await dispatchAndWait(h);
  assert.ok(Date.now() - started < 5_000, 'child was not killed');
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(writes(h.wbCalls), []);
  const row = h.runRow(runId);
  assert.equal(row?.['status'], 'lost_claim');
  assert.equal(row?.['outcome'], 'lost_claim');
  assert.equal(h.events().at(-1)?.kind, 'run_end');
  assert.equal(existsSync(join(h.dataDir, 'repos', `overpour--${TICKET_ID}`)), false);
});

test('a 409 landing after stop still wins: outcome lost_claim, zero Workbench writes', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', delayMs: 10_000, heartbeatError: 409, heartbeatMs: 20, heartbeatDelayMs: 300 });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const runId = guard.runId ?? '';
  await waitFor(() => h.wbCalls.some((c) => c.method === 'heartbeat'));
  await h.sup.stop(runId, 'Kevin asked to stop');
  assert.deepEqual(writes(h.wbCalls), []);
  const row = h.runRow(runId);
  assert.equal(row?.['status'], 'lost_claim');
  assert.equal(row?.['outcome'], 'lost_claim');
});

for (const [byKevin, owner] of [[true, 'user'], [false, 'agent']] as const) {
  test(`BENCH-309: a stopped run's block is ${owner}-owned when the stop ${byKevin ? 'is' : 'is not'} Kevin's and no hold can be recorded`, async () => {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', delayMs: 10_000 });
    const runId = (await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH })).runId ?? '';
    await waitFor(() => h.spawns.length === 1);
    await h.sup.stop(runId, 'enough', byKevin);
    const patch = h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as { blocker: { resolution: { owner: string } } };
    assert.equal(patch.blocker.resolution.owner, owner);
  });
}

test('other heartbeat errors are logged and the run continues', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 150, heartbeatError: 503 });
  const runId = await dispatchAndWait(h);
  assert.ok(h.events().some((e) => e.kind === 'error' && String(e.payload['message']).includes('heartbeat')));
  assert.equal(h.wbCalls.filter((c) => c.method === 'heartbeat').length, 3, 'BULLPEN-236 (reviewer on BULLPEN-188): the first renewal is retried');
  assert.equal(h.runRow(runId)?.['status'], 'done');
});

test('BULLPEN-276: a run that is ending starts no further renewal, after a first renewal or a later beat', async () => {
  for (const [name, options, spawned] of [
    ['a failed first renewal is not retried', { heartbeatError: 503, heartbeatDelayMs: 100 }, 0],
    ['the interval stops renewing while the coordinator is being killed', { heartbeatMs: 10, ignoreSigterm: true, killGraceMs: 300 }, 1],
  ] as const) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', delayMs: 10_000, ...options });
    const beats = (): number => h.wbCalls.filter((call) => call.method === 'heartbeat').length;
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    await waitFor(() => beats() > 0 && h.spawns.length >= spawned);
    if (spawned > 0) await new Promise((resolve) => setTimeout(resolve, 200));
    const stopped = h.sup.stop(guard.runId ?? '', 'Kevin asked to stop');
    const atStop = beats();
    await stopped;
    assert.equal(beats(), atStop, name);
  }
});
