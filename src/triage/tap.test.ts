import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createTriageTapHandler, handleTriageTap } from './tap.js';
import type { TapWorkbench } from './tap.js';

interface Calls {
  updates: Array<[string, number, Record<string, unknown>]>;
  comments: Array<[string, string]>;
}

function fakeWorkbench(calls: Calls, status = 'blocked', failUpdate = false): TapWorkbench {
  return {
    async getTicket(id): Promise<WorkbenchTicket> {
      return { id, projectId: 'pour', title: 't', description: '', acceptance: '', status, version: 9, labels: [], priority: 2, createdBy: 'human' };
    },
    async updateTicket(id, version, patch): Promise<WorkbenchTicket> {
      if (failUpdate) throw new WorkbenchError('stale', 409, 'stale_version');
      calls.updates.push([id, version, patch]);
      return { id, projectId: 'pour', title: 't', description: '', acceptance: '', status: String(patch['status']), version: 10, labels: [], priority: 2, createdBy: 'human' };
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

const PROVENANCE_QUESTION = 'This ticket came from outside (creator github-sync). Work it?';

test('provenance question, Work it: the ticket goes to Ready with no blocker, and Kevin\'s choice is commented', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, ['Work it', 'Cancel it'], true);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex: 0 });
  assert.equal(reply, 'POUR-4: Work it. Moved to Ready.');
  assert.deepEqual(calls.updates, [['POUR-4', 9, { status: 'ready', blocker: null }]]);
  assert.match(calls.comments[0]?.[1] ?? '', /^Kevin chose: Work it \(via Telegram, on Kevin's tap\)/);
  const answer = listEvents(db, 0, 10).find((event) => event.kind === 'triage_answer');
  assert.equal(answer?.actor, 'kevin');
  assert.deepEqual(answer?.payload, { triageEventId: id, ticket: 'POUR-4', question: PROVENANCE_QUESTION, option: 'Work it', result: 'ready' });
});

test('provenance question, Cancel it: the ticket is cancelled with resolution cancelled', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, ['Work it', 'Cancel it'], true);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex: 1 });
  assert.equal(reply, 'POUR-4: Cancel it. Cancelled.');
  assert.deepEqual(calls.updates[0]?.[2], { status: 'cancelled', cancellation: { resolution: 'cancelled', reason: "Kevin chose: Cancel it (via Telegram, on Kevin's tap)" } });
  assert.equal(calls.comments.length, 1);
});

test('any other question: the choice is commented first, then the ticket goes back to backlog for Tess', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex: 1 });
  assert.equal(reply, 'POUR-5: SQLite. Answer posted; Tess will triage it again.');
  assert.deepEqual(calls.comments, [['POUR-5', "Kevin chose: SQLite (via Telegram, on Kevin's tap). Question: Postgres or SQLite?"]]);
  assert.deepEqual(calls.updates, [['POUR-5', 9, { status: 'backlog', blocker: null }]]);
});

test('a "Work it" option on a model question is not the provenance action', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Do it now?', ['Work it', 'Later'], false);
  await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex: 0 });
  assert.equal(calls.updates[0]?.[2]['status'], 'backlog');
});

test('unknown, out-of-range, already answered and superseded taps are ignored with no writes', async () => {
  const { db, calls } = setup();
  const deps = { db, redactor: new Redactor(), workbench: fakeWorkbench(calls) };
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
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, 'ready') }, { eventId: id, optionIndex: 0 });
  assert.equal(reply, 'POUR-5 is no longer blocked, so your answer changed nothing.');
  assert.deepEqual(calls, { updates: [], comments: [] });
});

test('the handler replies to Kevin, logs an ignored tap and reports a Workbench refusal', async () => {
  const { db, calls } = setup();
  const notices: Notice[] = [];
  const notifier = { notify: async (notice: Notice): Promise<'sent'> => { notices.push(notice); return 'sent'; } };
  const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, ['Work it', 'Cancel it'], true);
  await createTriageTapHandler({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, 'blocked', true), notifier })({ eventId: id, optionIndex: 0 });
  assert.deepEqual(notices, [{ kind: 'command_reply', text: 'Could not apply your answer for POUR-4 (Workbench 409). Nothing more was changed.' }]);
  await createTriageTapHandler({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls), notifier })({ eventId: 4242, optionIndex: 0 });
  assert.equal(notices.length, 1);
  assert.equal(listEvents(db, 0, 20).filter((event) => event.kind === 'error' && event.payload['stage'] === 'triage_tap').length, 1);
});

test('a ticket edited after triage blocked it is not made ready by Work it: refused, commented and sent back to backlog', async () => {
  for (const optionIndex of [0, 1]) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, ['Work it', 'Cancel it'], true, 8);
    const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex });
    assert.match(reply ?? '', /Not applied: the ticket changed after Tess asked/);
    assert.deepEqual(calls.updates, [['POUR-4', 9, { status: 'backlog', blocker: null }]]);
    assert.match(calls.comments[0]?.[1] ?? '', /was not applied: the ticket changed after triage asked \(version 8, now 9\)/);
    const answer = listEvents(db, 0, 10).find((event) => event.kind === 'triage_answer');
    assert.equal(answer?.payload['result'], 'refused');
  }
});

test('a question stored without a version is never applied', async () => {
  const { db, calls } = setup();
  const id = appendEvent(db, new Redactor(), {
    actor: 'triage', kind: 'triage', project: 'pour', ticket: 'POUR-4',
    payload: { ticket: 'POUR-4', action: 'blocked', question: PROVENANCE_QUESTION, options: ['Work it', 'Cancel it'], provenance: true },
  });
  await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls) }, { eventId: id, optionIndex: 0 });
  assert.equal(calls.updates[0]?.[2]['status'], 'backlog');
});
