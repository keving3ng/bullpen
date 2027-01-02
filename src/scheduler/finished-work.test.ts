import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { saveRunFact } from '../coordinator/run-facts.js';
import { AGENT_STOP_ACTION } from '../kevin-hold.js';
import { hasDueSecondChecks } from '../release/second-check.js';
import { SECOND_AGENT_ACTION, SECOND_CHECK_ACTION } from '../second-agent.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import type { EventKind } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { ReadyCandidate } from './auto-dispatch.js';
import { withoutFinishedWork } from './finished-work.js';

const ID = 'BULLPEN-7';
const COMMIT = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const EARLIER = '2026-01-01T00:00:00.000Z';
const RESULT = { status: 'done', summary: 'The timer works', evidence: { commit: COMMIT, release_id: 'r', health: 'ok' } };
const DONE = { kind: 'done', result: RESULT };
const UNFINISHED = { kind: 'blocked', reason: 'half of it is missing', fromCoordinator: true };
const WAITS_FOR_RELEASE = { kind: 'blocked', reason: 'merged', releaseWait: COMMIT };
const REDACTOR = new Redactor();

interface Patch {
  status: string;
  result?: string;
  blocker: { reason: string; check_after: number; resolution: { action: string } };
}

interface World {
  db: DatabaseSync;
  patches: Patch[];
  state: TicketState;
  failing: boolean;
  startable: () => Promise<boolean>;
}

function world(labels: string[] = [], result?: string): World {
  const db = openDatabase(':memory:');
  const ticket: WorkbenchTicket = { id: ID, projectId: 'bullpen', title: 't', description: 'd', acceptance: 'a', status: 'ready', priority: 2, labels, version: 1, createdBy: 'human' };
  const candidate: ReadyCandidate = { project: 'bullpen', ticket: ID, title: 't', priority: 2, directiveId: 0, verdict: 'admissible' };
  const w: World = {
    db, patches: [], failing: false,
    state: { ticket, blocker: undefined, ...(result === undefined ? {} : { result }) },
    startable: async () => (await withoutFinishedWork({
      db, redactor: REDACTOR, now: () => new Date(),
      workbench: {
        getTicketState: async () => w.state,
        updateTicket: async (_id, _version, patch) => {
          if (w.failing) throw new Error('Workbench is down');
          w.patches.push(patch as unknown as Patch);
          return w.state.ticket;
        },
      },
    }, [candidate])).length === 1,
  };
  return w;
}

function release({ db }: World, reverted: string[] = []): void {
  db.prepare("INSERT INTO self_releases (id, started_at, head, tickets, anchor, closable, untrusted, shipped_commits, reverted, state) VALUES ('live', ?, ?, ?, ?, '[]', '[]', ?, ?, 'succeeded')")
    .run(EARLIER, HEAD, JSON.stringify([ID]), ID, JSON.stringify([COMMIT]), JSON.stringify(reverted));
}

function endedRun({ db }: World, id: string, decision: Record<string, unknown>, isWritten: boolean): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at) VALUES (?, 'bullpen', ?, 0, 'ended', ?, ?)").run(id, ID, EARLIER, EARLIER);
  saveRunFact(db, REDACTOR, id, 'finalDecision', decision);
  saveRunFact(db, REDACTOR, id, 'resultWritten', isWritten);
}

function said({ db }: World, kind: EventKind, payload: Record<string, unknown>, ticket: string | undefined = ID): void {
  appendEvent(db, REDACTOR, { actor: 'x', kind, ...(ticket === undefined ? {} : { ticket }), payload });
}

test('BULLPEN-869: a ready ticket whose work is live goes to the second check instead of a run, and that check is due at once', async () => {
  for (const [name, prepare] of [
    ['landed outside a run', () => undefined],
    ['its run waited for the release', (w: World) => endedRun(w, 'r1', WAITS_FOR_RELEASE, true)],
    ['a later run timed out', (w: World) => { endedRun(w, 'r1', WAITS_FOR_RELEASE, true); endedRun(w, 'r2', { kind: 'timed_out', reason: 'too long' }, true); }],
  ] as const) {
    const w = world();
    release(w);
    prepare(w);
    assert.equal(await w.startable(), false, name);
    assert.deepEqual(w.patches.map((patch) => [patch.status, patch.blocker.resolution.action]), [['blocked', SECOND_CHECK_ACTION]], name);
    assert.equal(hasDueSecondChecks(w.db, new Date()), true, name);
  }
});

test('BULLPEN-869: live work runs again only when something is missing or someone sent it back', async () => {
  const cases: Array<[string, (w: World) => void, boolean]> = [
    ['the second check named a missing part', (w) => said(w, 'deploy', { stage: 'second_check_settled', result: 'returned' }), true],
    ['Kevin sent it back', (w) => said(w, 'ticket_decision', { result: 'ready' }), true],
    ['it was reopened', (w) => said(w, 'ticket_reopened', { status: 'ready' }), true],
    ['the release reviewer wants a fix', (w) => said(w, 'deploy', { stage: 'release_rework', rerun: true }), true],
    ['the release closed it and it was opened again', (w) => said(w, 'deploy', { stage: 'release_live', closed: [ID], skipped: [] }, undefined), true],
    ['its last run said what is left', (w) => endedRun(w, 'r1', UNFINISHED, true), true],
    ['its last test run failed', (w) => { endedRun(w, 'r1', WAITS_FOR_RELEASE, true); saveRunFact(w.db, REDACTOR, 'r1', 'testsFailed', true); }, true],
    ['the release left it for review', (w) => said(w, 'deploy', { stage: 'release_live', closed: [], skipped: [{ ticket: ID, status: 'for review' }] }, undefined), false],
    ['Kevin decided something else', (w) => said(w, 'ticket_decision', { result: 'refused' }), false],
  ];
  for (const [name, prepare, starts] of cases) {
    const w = world();
    release(w);
    prepare(w);
    assert.equal(await w.startable(), starts, name);
    assert.equal(w.patches.length, starts ? 0 : 1, name);
  }
  const reverted = world();
  release(reverted, [ID]);
  assert.equal(await reverted.startable(), true, 'its work was reverted');
  assert.equal(await world().startable(), true, 'nothing of it is live');
  const closedByHand = world([], 'done earlier');
  release(closedByHand);
  assert.equal(await closedByHand.startable(), true, 'it was done and opened again');
});

test('BULLPEN-869: work the second agent left to Leon stays parked when its wait runs out, until someone moves it back', async () => {
  const w = world();
  release(w);
  said(w, 'deploy', { stage: 'second_check_settled', result: 'returned' });
  said(w, 'deploy', { stage: 'second_check_settled', result: 'leon' });
  assert.equal(await w.startable(), false);
  assert.equal(w.patches[0]?.blocker.resolution.action, AGENT_STOP_ACTION);
  assert.ok((w.patches[0]?.blocker.check_after ?? 0) > Date.now() / 1000 + 300 * 24 * 60 * 60, 'its wait does not run out again');
  assert.equal(await w.startable(), true);
});

test('BULLPEN-869: a security ticket finished before parking existed is parked for a second agent with its result, and never closed', async () => {
  const w = world(['security']);
  endedRun(w, 'r1', DONE, false);
  assert.equal(await w.startable(), false);
  const [patch] = w.patches;
  assert.deepEqual([patch?.status, patch?.blocker.resolution.action], ['blocked', SECOND_AGENT_ACTION]);
  assert.match(patch?.blocker.reason ?? '', new RegExp(COMMIT));
  assert.ok(patch?.result?.includes(RESULT.summary));
  assert.equal(hasDueSecondChecks(w.db, new Date()), false, 'no automatic check can close it');
  assert.equal(await w.startable(), true, 'the second agent sent it back');
  assert.equal(w.patches.length, 1);
});

test('BULLPEN-869: a live security ticket is parked once, and runs when it was parked before or is not finished', async () => {
  const parked = { kind: 'blocked', reason: 'Finished', secondAgent: {} };
  const cases: Array<[string, (w: World) => void, boolean]> = [
    ['never parked', () => undefined, false],
    ['its last run parked it', (w) => endedRun(w, 'r1', parked, true), true],
    ['its last run could not park it', (w) => endedRun(w, 'r1', parked, false), false],
    ['the release parked it', (w) => said(w, 'deploy', { stage: 'release_live', closed: [], skipped: [{ ticket: ID, status: 'for a second agent' }] }, undefined), true],
    ['its last run said what is left', (w) => { endedRun(w, 'r1', DONE, false); endedRun(w, 'r2', UNFINISHED, true); }, true],
  ];
  for (const [name, prepare, starts] of cases) {
    const w = world(['security']);
    release(w);
    prepare(w);
    assert.equal(await w.startable(), starts, name);
    assert.deepEqual(w.patches.map((patch) => patch.blocker.resolution.action), starts ? [] : [SECOND_AGENT_ACTION], name);
  }
});

test('BULLPEN-869: when the parking cannot be written the ticket is not started, the failure is logged and the next beat parks it', async () => {
  const w = world();
  release(w);
  w.failing = true;
  assert.equal(await w.startable(), false);
  assert.match(String(w.db.prepare("SELECT payload FROM events WHERE kind = 'error'").get()?.['payload']), /Workbench is down/);
  w.failing = false;
  assert.equal(await w.startable(), false);
  assert.equal(w.patches.length, 1);
});
