import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalWaitReason } from '../coordinator/self-deploy-record.js';
import { openDatabase } from '../store/db.js';
import type { HistoryFeed } from './feed.js';
import { HistorySource } from './source.js';

const HOUR = 3_600;
/** 2026-12-01T12:00:00Z */
const START = 1_796_126_400;
const NOW = new Date('2026-12-08T12:00:00Z');
const COORDINATOR = 'bullpen-coord-alpha-X';

type Step = [hour: number, kind: string, body: object | string, actor?: string];

const blocked = (owner: string): object => ({ status: 'blocked', blocker: { cause: 'user_input', reason: 'PRIVATE', resolution: { owner } } });
const CREATED: Step = [0, 'created', { status: 'ready', title: 'PRIVATE' }];
const CLAIM: Step = [1, 'claim', 'claim', COORDINATOR];
const done = (hour: number, extra: object = {}): Step => [hour, 'updated', { status: 'done', ...extra }, COORDINATOR];

async function build(tickets: { id: string; steps: Step[]; task?: object }[], runs: [ticket: string, cost: number | null][] = []): Promise<HistoryFeed> {
  const db = openDatabase(':memory:');
  runs.forEach(([ticket, cost], index) => {
    // A null cost stands for a run with an attempt that never reported (cost_complete 0).
    db.prepare('INSERT INTO runs (id, project, ticket, directive, status, started_at, cost_usd, cost_complete) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
      .run(`run-${index}`, 'alpha', ticket, 'ended', NOW.toISOString(), cost ?? 1, cost === null ? 0 : 1);
  });
  let eventId = 0;
  const events = tickets.flatMap(({ id, steps }) => steps.map(([hour, kind, body, actor]) => ({
    id: (eventId += 1), task_id: id, kind, actor: actor ?? 'someone', created_at: START + hour * HOUR,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })));
  const tasks = tickets.map(({ id, task }) => ({
    id, project_id: 'alpha', title: 'PRIVATE', labels: [], work_type: 'planned', created_at: START, completed_at: START + HOUR, ...task,
  }));
  const source = new HistorySource({
    db,
    workbench: { listDoneTasks: () => Promise.resolve(tasks), listEvents: () => Promise.resolve(events) },
    timeZone: 'America/Toronto',
    now: () => NOW,
    onError: (error) => assert.fail(String(error)),
  });
  assert.equal(source.read(), undefined);
  await source.refresh();
  const feed = source.read();
  assert.ok(feed);
  return feed;
}

const changesOf = (feed: HistoryFeed) => feed.days.flatMap((day) => day.changes);

test('BULLPEN-96: only shipped changes are listed, with no ticket text', async () => {
  const shipped = [CREATED, done(2)];
  const feed = await build([
    { id: 'A-1', steps: shipped },
    { id: 'A-2', steps: shipped, task: { labels: ['imported'] } },
    { id: 'A-3', steps: shipped, task: { work_type: 'research' } },
    { id: 'A-4', steps: shipped, task: { title: 'Read-only working-tree audit' } },
    { id: 'A-5', steps: shipped },
    { id: 'A-6', steps: shipped, task: { parent_id: 'A-5' } },
    { id: 'A-7', steps: [[0, 'created', { status: 'done' }]] },
    { id: 'A-8', steps: [CREATED] },
  ]);
  assert.deepEqual(changesOf(feed).map((change) => change.ticket), ['A-1', 'A-6']);
  assert.doesNotMatch(JSON.stringify(feed), /PRIVATE/);
});

test('BULLPEN-96: time waiting on Kevin comes from the event log, or is unknown', async () => {
  const cases: [name: string, steps: Step[], expected: number | 'unknown'][] = [
    ['never blocked', [CREATED, CLAIM, done(5)], 0],
    ['blocked on Kevin', [CREATED, [2, 'updated', blocked('user')], [5, 'updated', { status: 'ready' }], done(6)], 3],
    ['blocked on an agent', [CREATED, [2, 'updated', blocked('agent')], done(6)], 0],
    ['handed from an agent to Kevin', [CREATED, [2, 'updated', blocked('agent')], [3, 'updated', { blocker: { resolution: { owner: 'user' } } }], done(7, { blocker: null })], 4],
    ['review Kevin decided', [CREATED, [2, 'updated', { status: 'review' }], [6, 'review_decided', { to: 'done' }]], 4],
    ['BULLPEN-96 review closed with no decision', [CREATED, [2, 'updated', { status: 'review' }], done(6)], 'unknown'],
    ['release then claim', [CREATED, CLAIM, [2, 'release', 'limit'], [3, 'claim', 'claim'], done(4)], 0],
    ['release that had blocked', [CREATED, CLAIM, [2, 'release', 'stopped'], [3, 'updated', { status: 'ready' }], done(4)], 'unknown'],
    ['keg-stamper tap, whoever owns the blocker', [CREATED, [2, 'updated', { status: 'blocked', blocker: { reason: approvalWaitReason('abc'), resolution: { owner: 'agent', action: 'Leon reviews' } } }], done(4)], 2],
    ['left for Leon to review', [CREATED, [2, 'updated', { status: 'blocked', blocker: { reason: 'PRIVATE', resolution: { owner: 'agent', action: 'Leon reviews' } } }], done(4)], 'unknown'],
    ['blocked with no owner', [CREATED, [2, 'updated', { status: 'blocked' }], done(4)], 'unknown'],
  ];
  for (const [name, steps, expected] of cases) {
    const [change] = changesOf(await build([{ id: 'A-1', steps }]));
    assert.equal(change?.waiting_on_kevin_hours, expected, name);
  }
});

test('BULLPEN-96: Claude cost is unknown unless every piece of work is a Bullpen run that reported one', async () => {
  const worked = [CREATED, CLAIM, done(2)];
  const feed = await build(
    [
      { id: 'A-1', steps: worked },
      { id: 'A-2', steps: worked },
      { id: 'A-3', steps: worked },
      { id: 'A-4', steps: [CREATED, [1, 'claim', 'claim', 'claude-mac'], done(2)] },
    ],
    [['A-1', 1.5], ['A-1', 0.25], ['A-2', 2], ['A-2', null], ['A-4', 1]],
  );
  assert.deepEqual(changesOf(feed).map((change) => change.claude_cost_usd), [1.75, 'unknown', 'unknown', 'unknown']);
});

test('BULLPEN-96: review findings: repeated tasks count once, later hand closes are undated, thin waiting records are unknown', async () => {
  const unowned: Step = [1, 'updated', { status: 'blocked' }];
  const byHand: Step[] = [CREATED, unowned, [5, 'completed_retroactively', {}, 'claude-mac'], [5, 'updated', { status: 'done' }, 'claude-mac']];
  const byCoordinator: Step[] = [CREATED, unowned, [5, 'completed_retroactively', {}, COORDINATOR], done(5)];
  const feed = await build([{ id: 'A-1', steps: byHand }, { id: 'A-1', steps: [] }, { id: 'A-2', steps: byCoordinator }, { id: 'A-3', steps: [CREATED, done(2)] }]);
  assert.deepEqual(changesOf(feed).map((change) => [change.ticket, change.idea_to_live_hours]), [['A-3', 2], ['A-1', 'unknown'], ['A-2', 5]]);
  assert.deepEqual(feed.weeks[1]?.waiting_on_kevin_hours_per_change, { value: 'unknown', known: 1 });
});

test('BULLPEN-96: weekly numbers summarise the same changes, as far back as the record goes', async () => {
  const feed = await build(
    [
      { id: 'A-1', steps: [CREATED, CLAIM, done(2)] },
      // Sent back after the hand-in: ships at the final done.
      { id: 'A-2', steps: [CREATED, [1, 'updated', { status: 'review' }], [2, 'review_decided', { to: 'ready' }], done(6)] },
      // Approved after review: ships at the hand-in, not at the approval.
      { id: 'A-3', steps: [CREATED, [10, 'updated', { status: 'review' }], [14, 'review_decided', { to: 'done' }]] },
      // A failed verification may or may not have meant rework.
      { id: 'A-4', steps: [CREATED, [1, 'updated', { status: 'blocked', blocker: { cause: 'verification', resolution: { owner: 'agent', action: 'retry' } } }], done(6)] },
      // Claimed again after failing verification: rework.
      { id: 'A-5', steps: [CREATED, [1, 'updated', { status: 'blocked', blocker: { cause: 'verification', resolution: { owner: 'agent', action: 'retry' } } }], [2, 'updated', { status: 'ready' }], [3, 'claim', 'claim'], done(6)] },
    ],
    [['A-1', 3]],
  );
  assert.deepEqual(feed.weeks, [
    {
      from: '2026-12-02', to: '2026-12-08', shipped: 0,
      idea_to_live_hours: { value: 'unknown', known: 0 }, waiting_on_kevin_hours_per_change: { value: 'unknown', known: 0 },
      reworked_share: { value: 'unknown', known: 0 }, claude_cost_usd_per_change: { value: 'unknown', known: 0 },
    },
    {
      from: '2026-11-25', to: '2026-12-01', shipped: 5,
      // A-2 waited 1 h and A-3 4 h; A-4 and A-5 were blocked on an agent.
      idea_to_live_hours: { value: 6, known: 5 }, waiting_on_kevin_hours_per_change: { value: 1, known: 5 },
      // A-4's record cannot say.
      reworked_share: { value: 0.5, known: 4 }, claude_cost_usd_per_change: { value: 3, known: 1 },
    },
  ]);
});

test('BULLPEN-96: a failed rebuild is reported, retried ever more slowly, and leaves no made-up feed', async () => {
  const errors: unknown[] = [];
  let clock = NOW.getTime();
  const source = new HistorySource({
    db: openDatabase(':memory:'),
    workbench: { listDoneTasks: () => Promise.reject(new Error('down')), listEvents: () => Promise.resolve([]) },
    timeZone: 'America/Toronto',
    now: () => new Date(clock),
    onError: (error) => errors.push(error),
  });
  await source.refresh();
  assert.equal(source.read(), undefined);
  assert.equal(errors.length, 1);
  // Seconds after the previous failure, and the number of failures once a read then has had its chance to retry.
  for (const [seconds, expected] of [[59, 1], [1, 2], [60, 2], [60, 3]] as const) {
    clock += seconds * 1_000;
    source.read();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(errors.length, expected, `after ${seconds}s`);
  }
});

test('BULLPEN-267: ticket timelines give stage counts and median waits, each ticket once per stage, never a merge as live', async () => {
  const awaiting = { status: 'blocked', blocker: { cause: 'dependency', reason: 'PRIVATE', resolution: { owner: 'agent', action: 'ships with next self-deploy' } } };
  const failedCheck = { status: 'blocked', blocker: { cause: 'verification', reason: 'PRIVATE', resolution: { owner: 'agent', action: 'Leon reviews' } } };
  const liveEvidence = { result: `PRIVATE\n\nEvidence: ${JSON.stringify({ commit: 'abc', release_id: 'rel-1', health: 'watch passed' })}` };
  const releaseJobProof = { result: 'Live: shipped by Bullpen\'s release job in Keg release rel-2 (self-deploy sd-2) at abc.\n\n## Proof\nlive: Keg release rel-2, self-deploy sd-2 succeeded, commit abc, health watch passed' };
  const merged = { result: `PRIVATE\n\nEvidence: ${JSON.stringify({ commit: 'abc', health: 'pushed to main by Bullpen after the denied-paths check' })}` };
  const feed = await build([
    // Released by its own run, but no claim is logged: neither wait is known.
    { id: 'A-1', steps: [CREATED, done(3, liveEvidence)] },
    // Merged, waited 6 h for the release job, then live.
    { id: 'A-2', steps: [CREATED, [2, 'claim', 'claim', COORDINATOR], [4, 'updated', awaiting, COORDINATOR], [10, 'updated', { status: 'done', blocker: null, ...releaseJobProof }]] },
    // A retry: failed a check, back to Ready, claimed again, now waiting for release. Queued and active count once.
    { id: 'A-3', steps: [CREATED, CLAIM, [2, 'updated', failedCheck, COORDINATOR], [5, 'updated', { status: 'ready' }], [6, 'claim', 'claim', COORDINATOR], [9, 'updated', awaiting, COORDINATOR]] },
    // A failed release: waiting for release, then held for rework, so it is an outside wait and never live.
    { id: 'A-4', steps: [CREATED, CLAIM, [3, 'updated', awaiting, COORDINATOR], [5, 'updated', { blocker: failedCheck.blocker }]] },
    // A merge closed as done with no release: implemented and verified, not live.
    { id: 'A-5', steps: [CREATED, CLAIM, done(2, merged)] },
    { id: 'A-6', steps: [CREATED] },
    // Handed in for review after 2 h and approved much later: implemented at the hand-in, still not live.
    { id: 'A-7', steps: [CREATED, CLAIM, [3, 'updated', { status: 'review' }, COORDINATOR], [20, 'review_decided', { to: 'done' }, 'kevin']] },
  ]);
  const counts = (queued: number, active: number, implemented: number, release: number, live: number, external: number) => ({
    queued, active, implemented_verified: implemented, waiting_for_release: release, live, external,
  });
  assert.deepEqual(feed.flow.now, counts(1, 0, 2, 1, 2, 1));
  assert.deepEqual(feed.flow.windows.map((window) => window.days), [7, 30]);
  for (const window of feed.flow.windows) {
    assert.equal(window.to, NOW.toISOString());
    assert.deepEqual(window.entered, counts(7, 5, 2, 3, 2, 3), `${window.days} days`);
    // A-2 2 h, A-3 8 h (claim to its wait for release), A-4 2 h, A-5 1 h, A-7 2 h; A-1 unknown.
    assert.deepEqual(window.implementation_hours, { value: 2, known: 5, tickets: 6 });
    // A-2 waited 6 h; A-1 went live in its run.
    assert.deepEqual(window.release_wait_hours, { value: 6, known: 1, tickets: 2 });
  }
  const reviewed = await build([{ id: 'A-7', steps: [CREATED, CLAIM, [3, 'updated', { status: 'review' }, COORDINATOR], [20, 'review_decided', { to: 'done' }, 'kevin']] }]);
  assert.equal(reviewed.flow.windows[0]?.implementation_hours.value, 2, 'implemented at the hand-in, not at the approval');
});
