import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketBlocker, TicketState, WorkbenchTicket } from '../clients/workbench.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { ticketFingerprint } from './approval.js';
import { createTriageTapHandler, handleTriageTap } from './tap.js';
import { startApprovedTicket } from './start-now.js';
import { placeHold } from '../holds.js';
import { SELF_UNTRUSTED_REASON } from '../dispatch-authority.js';
import type { ProjectConfig } from '../config.js';
import type { GuardResult } from '../directives.js';

type Started = GuardResult & { runId?: string };
import type { TapWorkbench } from './tap.js';

interface Calls {
  updates: Array<[string, number, Record<string, unknown>]>;
  comments: Array<[string, string]>;
}

interface FakeOptions {
  status?: string;
  failUpdate?: boolean;
  /** The ticket's current blocker; default: Tess's latest stored question for it (cause user_input). */
  blocker?: TicketBlocker | null;
}

function ticketOf(id: string, status: string, version: number): WorkbenchTicket {
  return { id, projectId: 'pour', title: 't', description: '', acceptance: '', status, version, labels: [], priority: 2, createdBy: 'human' };
}

function latestQuestion(db: DatabaseSync, id: string): string {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'triage' AND ticket = ? ORDER BY id DESC LIMIT 1").get(id);
  return row === undefined ? '' : String(JSON.parse(String(row['payload']))['question'] ?? '');
}

function fakeWorkbench(calls: Calls, db: DatabaseSync, options: FakeOptions = {}): TapWorkbench {
  return {
    async getTicketState(id): Promise<TicketState> {
      const blocker = options.blocker === undefined ? { cause: 'user_input', reason: latestQuestion(db, id) } : options.blocker ?? undefined;
      return { ticket: ticketOf(id, options.status ?? 'blocked', 9), blocker };
    },
    async updateTicket(id, version, patch): Promise<WorkbenchTicket> {
      if (options.failUpdate === true) throw new WorkbenchError('stale', 409, 'stale_version');
      calls.updates.push([id, version, patch]);
      return ticketOf(id, String(patch['status']), version + 1);
    },
    async comment(id, body): Promise<void> {
      calls.comments.push([id, body]);
    },
  };
}

function blockedEvent(db: DatabaseSync, ticket: string, question: string, options: string[], provenance: boolean, version = 9): number {
  return appendEvent(db, new Redactor(), {
    actor: 'triage', kind: 'triage', project: 'pour', ticket,
    payload: { ticket, project: 'pour', action: 'blocked', fields: ['status', 'blocker'], commented: true, version, question, options, provenance },
  });
}

function setup(): { db: DatabaseSync; calls: Calls } {
  return { db: openDatabase(':memory:'), calls: { updates: [], comments: [] } };
}

const PROVENANCE_QUESTION = 'This ticket came from outside (creator github-sync). Add it to the queue, or start it now?';
const PROVENANCE_OPTIONS = ['Add to the queue', 'Start now', 'Not now', 'Cancel it'];
const READY_PATCH = { status: 'ready', blocker: null };

test('BULLPEN-198: each answer to the provenance question has its own effect, and Kevin\'s choice is commented and recorded', async () => {
  const cancel = { status: 'cancelled', cancellation: { resolution: 'cancelled', reason: "Kevin chose: Cancel it (via Telegram, on Kevin's tap)" } };
  const cases = [
    [0, ['POUR-4: Add to the queue. Moved to Ready: the heartbeat starts it in its normal cycle.'], READY_PATCH, 'ready'],
    [1, ['POUR-4: Start now. Moved to Ready and approved; starting it now (every usual limit still applies).', 'started POUR-4'], READY_PATCH, 'ready'],
    [2, ['POUR-4: Not now. Left as it is: it stays blocked.'], undefined, 'not_now'],
    [3, ['POUR-4: Cancel it. Cancelled.'], cancel, 'cancelled'],
  ] as const;
  for (const [optionIndex, replies, patch, result] of cases) {
    const { db, calls } = setup();
    const notices: Notice[] = [];
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true);
    const handle = createTriageTapHandler({
      db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db),
      notifier: { notify: async (notice: Notice): Promise<'sent'> => { notices.push(notice); return 'sent'; } },
      startNow: async (ticket) => `started ${ticket}`,
    });
    await handle({ eventId: id, optionIndex });
    const option = PROVENANCE_OPTIONS[optionIndex] ?? '';
    assert.deepEqual(notices, replies.map((text) => ({ kind: 'command_reply', text })), `${option}: only Start now starts it at once`);
    assert.deepEqual(calls.updates, patch === undefined ? [] : [['POUR-4', 9, patch]], option);
    assert.deepEqual(calls.comments, [['POUR-4', `Kevin chose: ${option} (via Telegram, on Kevin's tap). Question: ${PROVENANCE_QUESTION}`]], option);
    const answer = listEvents(db, 0, 10).find((event) => event.kind === 'triage_answer');
    assert.equal(answer?.actor, 'kevin');
    const version = patch === undefined ? null : 10;
    const fingerprint = patch === undefined ? null : ticketFingerprint(ticketOf('POUR-4', String(patch.status), 10));
    assert.deepEqual(answer?.payload, { triageEventId: id, ticket: 'POUR-4', question: PROVENANCE_QUESTION, option, optionIndex, result, version, fingerprint }, option);
    // Reviewer: "Not now" keeps the buttons live; any other answer closes the question.
    assert.equal(await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 0 }) !== undefined, result === 'not_now', option);
  }
});

test('any other question: the ticket goes back to needs_spec for Tess, then the choice is commented', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 1 });
  assert.equal(reply, 'POUR-5: SQLite. Answer recorded; Tess will triage it again.');
  assert.deepEqual(calls.comments, [['POUR-5', "Kevin chose: SQLite (via Telegram, on Kevin's tap). Question: Postgres or SQLite?"]]);
  assert.deepEqual(calls.updates, [['POUR-5', 9, { status: 'needs_spec', blocker: null }]]);
});

test('BULLPEN-198: an old "Work it" button on the provenance question queues the ticket; on a model question it is no provenance action', async () => {
  for (const [question, provenance, patch] of [['This ticket came from outside (creator github-sync). Work it?', true, READY_PATCH], ['Do it now?', false, { status: 'needs_spec', blocker: null }]] as const) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', question, ['Work it', 'Later'], provenance);
    await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 0 });
    assert.deepEqual(calls.updates, [['POUR-4', 9, patch]], question);
  }
});

test('unknown, out-of-range, already answered and superseded taps are ignored with no writes', async () => {
  const { db, calls } = setup();
  const deps = { db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) };
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  assert.equal(await handleTriageTap(deps, { eventId: 9999, optionIndex: 0 }), undefined);
  assert.equal(await handleTriageTap(deps, { eventId: id, optionIndex: 5 }), undefined);
  await handleTriageTap(deps, { eventId: id, optionIndex: 0 });
  assert.equal(await handleTriageTap(deps, { eventId: id, optionIndex: 1 }), undefined, 'already answered');
  const old = blockedEvent(db, 'POUR-6', 'A or B?', ['A', 'B'], false);
  blockedEvent(db, 'POUR-6', 'C or D?', ['C', 'D'], false);
  assert.equal(await handleTriageTap(deps, { eventId: old, optionIndex: 0 }), undefined, 'superseded by a later triage');
  assert.equal(calls.updates.length, 1);
});

test('a ticket that is no longer blocked is left alone', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db, { status: 'ready' }) }, { eventId: id, optionIndex: 0 });
  assert.equal(reply, 'POUR-5 is no longer blocked, so your answer changed nothing.');
  assert.deepEqual(calls, { updates: [], comments: [] });
});

test('the handler replies to Kevin, logs an ignored tap and reports a Workbench refusal', async () => {
  const { db, calls } = setup();
  const notices: Notice[] = [];
  const notifier = { notify: async (notice: Notice): Promise<'sent'> => { notices.push(notice); return 'sent'; } };
  const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true);
  await createTriageTapHandler({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db, { failUpdate: true }), notifier })({ eventId: id, optionIndex: 0 });
  assert.deepEqual(notices, [{ kind: 'command_reply', text: 'Could not apply your answer for POUR-4 (Workbench 409). Nothing more was changed.' }]);
  await createTriageTapHandler({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db), notifier })({ eventId: 4242, optionIndex: 0 });
  assert.equal(notices.length, 1);
  assert.equal(listEvents(db, 0, 20).filter((event) => event.kind === 'error' && event.payload['stage'] === 'triage_tap').length, 1);
});

test('a ticket edited after triage blocked it is not touched by any tap: refused, only a comment', async () => {
  for (const optionIndex of [0, 1]) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true, 8);
    const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex });
    assert.match(reply ?? '', /Not applied: the ticket changed after Tess asked/);
    assert.deepEqual(calls.updates, [], 'no PATCH: status and blocker stay');
    assert.match(calls.comments[0]?.[1] ?? '', /was not applied: the ticket changed after triage asked \(version 8, now 9\)/);
    const answer = listEvents(db, 0, 10).find((event) => event.kind === 'triage_answer');
    assert.equal(answer?.payload['result'], 'refused');
    assert.equal(answer?.payload['version'], null);
  }
});

test('a ticket blocked by a coordinator after Tess asked keeps that blocker and is not moved', async () => {
  for (const [question, options, provenance] of [[PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true], ['A or B?', ['A', 'B'], false]] as const) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', question, [...options], provenance);
    const blocker = { cause: 'external_system', reason: 'deploy failed: Keg unreachable' };
    for (const optionIndex of [0, 1]) {
      await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db, { blocker }) }, { eventId: id, optionIndex });
    }
    assert.deepEqual(calls.updates, []);
    const otherReason = setup();
    const id2 = blockedEvent(otherReason.db, 'POUR-4', question, [...options], provenance);
    await handleTriageTap({ db: otherReason.db, redactor: new Redactor(), workbench: fakeWorkbench(otherReason.calls, otherReason.db, { blocker: { cause: 'user_input', reason: 'Another question?' } }) }, { eventId: id2, optionIndex: 0 });
    assert.deepEqual(otherReason.calls.updates, []);
  }
});

test('a question stored without a version is never applied, and the ticket is not touched', async () => {
  const { db, calls } = setup();
  const id = appendEvent(db, new Redactor(), {
    actor: 'triage', kind: 'triage', project: 'pour', ticket: 'POUR-4',
    payload: { ticket: 'POUR-4', action: 'blocked', question: PROVENANCE_QUESTION, options: PROVENANCE_OPTIONS, provenance: true },
  });
  await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 0 });
  assert.deepEqual(calls.updates, []);
  assert.equal(calls.comments.length, 1);
});

test('BULLPEN-198: "Start now" starts the approved ticket in code as Kevin\'s own start, unless a check refuses it', async () => {
  const pour: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'o/r', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };
  const started: Started = { ok: true, directiveId: 0, runId: 'r1' };
  const cases: ReadonlyArray<readonly [string, string, boolean, Started, string]> = [
    ['POUR-4', 'human', false, started, 'POUR-4 started (run r1).'],
    ['POUR-4', 'human', true, started, 'POUR-4 was not started: held by Kevin: later. It stays in the queue for the heartbeat.'],
    ['POUR-4', 'human', false, { ok: false, reason: 'repo_busy' }, 'POUR-4 was not started now: repo_busy. It stays in the queue for the heartbeat.'],
    ['BULLPEN-4', 'github-sync', false, started, `BULLPEN-4 was not started: ${SELF_UNTRUSTED_REASON}. It stays in the queue for the heartbeat.`],
  ];
  for (const [id, createdBy, held, result, reply] of cases) {
    const db = openDatabase(':memory:');
    if (held) placeHold(db, new Redactor(), { ticket: id, reason: 'later', actor: 'kevin', until: undefined, now: new Date() });
    const dispatched: unknown[] = [];
    const ticket = { ...ticketOf(id, 'ready', 10), createdBy, projectId: id.startsWith('BULLPEN') ? 'bullpen' : 'pour' };
    const projects = [pour, { ...pour, name: 'bullpen', workbenchProject: 'bullpen' }];
    const supervisor = { dispatch: async (request: unknown): Promise<Started> => { dispatched.push(request); return result; } };
    const text = await startApprovedTicket({ db, projects, workbench: { getTicket: async () => ticket }, supervisor, selfTrustedCreators: [], authCutover: async () => ({}), now: () => new Date() }, id);
    assert.equal(text, reply);
    const expected = held || id.startsWith('BULLPEN') ? [] : [{ project: 'overpour', ticket: id, directiveId: 0, priority: 2, autonomous: false }];
    assert.deepEqual(dispatched, expected, reply);
  }
});
