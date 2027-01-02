import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketBlocker, TicketState, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { EXTERNAL_UNAPPROVED_REASON, ticketFingerprint } from './approval.js';
import { OPUS } from '../models.js';
import { createTriageTapHandler, handleTriageTap, isOpenTriageQuestion } from './tap.js';
import { runTriage } from './runner.js';
import type { TriageRunDeps } from './runner.js';
import { createWorkbenchClient } from '../clients/workbench.js';
import { NO_CUTOVER } from '../creator-auth.js';
import { TAP_ACTION } from '../kevin-hold.js';
import { refuseUnapprovedExternalTicket } from './approval.js';
import { enforceProvenance } from './provenance.js';
import { startApprovedTicket } from './start-now.js';
import type { ReadyCandidate } from '../scheduler/auto-dispatch.js';
import type { ProjectConfig } from '../config.js';
import type { GuardResult } from '../directives.js';

type Started = GuardResult & { runId?: string };
import type { TapWorkbench } from './tap.js';

interface Calls {
  shapes: unknown[];
  updates: Array<[string, number, Record<string, unknown>]>;
  comments: Array<[string, string]>;
}

interface FakeOptions {
  status?: string;
  failUpdate?: boolean;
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
    async comment(id, body, shape): Promise<void> {
      calls.comments.push([id, body]);
      if (shape !== undefined) calls.shapes.push(shape);
    },
  };
}

function blockedEvent(db: DatabaseSync, ticket: string, question: string, options: string[], provenance: boolean, version = 9): number {
  return appendEvent(db, new Redactor(), {
    actor: 'triage', kind: 'triage', project: 'pour', ticket,
    payload: { ticket, project: 'pour', action: 'blocked', fields: ['status', 'blocker'], commented: true, version, question, options, provenance, recommended: { option: options[0] ?? '', reason: 'Reason.' } },
  });
}

function setup(): { db: DatabaseSync; calls: Calls } {
  return { db: openDatabase(':memory:'), calls: { updates: [], comments: [], shapes: [] } };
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
      startNow: async (ticket) => `started ${ticket.id}`,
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
    const model = patch === undefined ? null : OPUS;
    assert.deepEqual(answer?.payload, { triageEventId: id, ticket: 'POUR-4', question: PROVENANCE_QUESTION, option, optionIndex, result, version, fingerprint, model }, option);
    const again = async (index: number): Promise<boolean> => (await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: index })) !== undefined;
    assert.deepEqual([await again(2), await again(0)], [false, result === 'not_now'], option);
  }
});

test('BULLPEN-652: a tap answer to a triage question is recorded as Kevin\'s decision', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const recorded: string[][] = [];
  const recordKevinDecision = async (...decision: [string, string, string, boolean]): Promise<string> => { recorded.push(decision.map(String)); return 'Not recorded.'; };
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db), recordKevinDecision }, { eventId: id, optionIndex: 1 });
  assert.match(reply ?? '', /Not recorded\.$/);
  assert.deepEqual(recorded, [['POUR-5', 'Postgres or SQLite?', 'SQLite', 'false']]);
});

test('BULLPEN-652: a tap whose ticket write fails records no decision', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const recorded: string[][] = [];
  const recordKevinDecision = async (...decision: [string, string, string, boolean]): Promise<undefined> => { recorded.push(decision.map(String)); return undefined; };
  const workbench = { ...fakeWorkbench(calls, db), updateTicket: async () => { throw new WorkbenchError('conflict', 409); } };
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench, recordKevinDecision }, { eventId: id, optionIndex: 1 });
  assert.match(reply ?? '', /Could not apply/);
  assert.deepEqual(recorded, []);
});

test('any other question: the ticket goes back to needs_spec for Tess, then the choice is commented', async () => {
  const { db, calls } = setup();
  const id = blockedEvent(db, 'POUR-5', 'Postgres or SQLite?', ['Postgres', 'SQLite'], false);
  const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 1 });
  assert.equal(reply, 'POUR-5: SQLite. Answer recorded; Tess will triage it again.');
  assert.deepEqual(calls.comments, [['POUR-5', "Kevin chose: SQLite (via Telegram, on Kevin's tap). Question: Postgres or SQLite?"]]);
  assert.deepEqual(calls.shapes, [{ type: 'note', to: 'the next agent' }], 'BULLPEN-621: Kevin\'s choice is a note, which a default ticket read shows');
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
  assert.deepEqual(calls, { updates: [], comments: [], shapes: [] });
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

test('BULLPEN-742: a tap on a ticket edited after Tess asked is not applied, and the ticket goes back to triage', async () => {
  const lifted = { off_kevin_list: { withdrawn: 'The ticket changed after Tess asked, so the question no longer stands; triage looks at it again.' } };
  for (const [optionIndex, resolutionOwner, extra] of [[0, undefined, {}], [1, undefined, {}], [2, undefined, {}], [3, undefined, {}], [1, 'user', lifted]] as const) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true, 8);
    const blocker = { cause: 'user_input', reason: PROVENANCE_QUESTION, ...(resolutionOwner === undefined ? {} : { resolutionOwner }) };
    const recorded: string[] = [];
    const recordKevinDecision = async (ticket: string): Promise<undefined> => { recorded.push(ticket); return undefined; };
    const reply = await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db, { blocker }), recordKevinDecision }, { eventId: id, optionIndex, messageId: 88 });
    const option = PROVENANCE_OPTIONS[optionIndex] ?? '';
    assert.equal(reply, `POUR-4: ${option}. Not applied: the ticket changed after Tess asked. Tess will triage it again.`);
    assert.deepEqual(calls.updates, [['POUR-4', 9, { status: 'needs_spec', blocker: null, ...extra }]], `${option}: never ready or cancelled`);
    assert.match(calls.comments[0]?.[1] ?? '', /was not applied: the ticket changed after triage asked \(version 8, now 9\)/);
    assert.deepEqual(recorded, [], 'an answer that was not applied is no decision');
    const answer = listEvents(db, 0, 10).find((event) => event.kind === 'triage_answer');
    assert.deepEqual([answer?.payload['result'], answer?.payload['version'], answer?.payload['fingerprint']], ['requeued', null, null]);
  }
});

interface LiveTicket {
  detail: WorkbenchTaskDetail;
  blocker: TicketBlocker | undefined;
}

function liveWorkbench(live: LiveTicket, beforeUpdate: () => void = () => undefined): TriageRunDeps['workbench'] & TapWorkbench {
  return {
    listProjects: async () => [{ id: 'pour', name: 'pour', status: 'active' }],
    listTasks: async () => [{ ...live.detail }],
    listComments: async () => [],
    listDecisions: async () => [],
    getTicket: async () => ({ ...live.detail }),
    getTicketState: async () => ({ ticket: { ...live.detail }, blocker: live.blocker }),
    updateTicket: async (_id, version, patch) => {
      beforeUpdate();
      if (version !== live.detail.version) throw new WorkbenchError('stale', 409, 'stale_version');
      const blocker = patch['blocker'] as { cause: string; reason: string } | null;
      live.blocker = blocker === null ? undefined : { cause: blocker.cause, reason: blocker.reason };
      live.detail = { ...live.detail, status: String(patch['status']), version: version + 1 };
      return { ...live.detail };
    },
    claim: async () => { throw new Error('not claimed here'); },
    release: async () => undefined,
    comment: async () => undefined,
  };
}

test('BULLPEN-742: a version bump before the tap, or while it is written, ends in a fresh question that Kevin can answer', async () => {
  for (const bump of ['before the tap', 'during the write']) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const live: LiveTicket = {
      detail: { ...ticketOf('POUR-4', 'needs_spec', 1), createdAt: 1, claimActive: false, workType: 'planned', dependsOn: [], externalSource: true },
      blocker: undefined,
    };
    let bumpNow = false;
    const edit = (): void => { live.detail = { ...live.detail, version: live.detail.version + 1 }; };
    const workbench = liveWorkbench(live, () => { if (bumpNow) edit(); bumpNow = false; });
    const triage = (): Promise<unknown> => runTriage({
      db, redactor, workbench, questionCheck: async () => false, authCutover: async () => NO_CUTOVER, repoDocs: async () => [],
      decide: async () => ({ submitted: { action: 'ready' }, failure: undefined }),
    });
    const openQuestions = (): number[] => listEvents(db, 0, 100).filter((event) => event.kind === 'triage' && isOpenTriageQuestion(db, { eventId: event.id, ticket: 'POUR-4' })).map((event) => event.id);
    await triage();
    const [first = 0] = openQuestions();
    if (bump === 'before the tap') edit();
    else bumpNow = true;
    await handleTriageTap({ db, redactor, workbench }, { eventId: first, optionIndex: 0 });
    assert.equal(live.detail.status, 'needs_spec', bump);
    await triage();
    const [second = 0, ...others] = openQuestions();
    assert.deepEqual([live.detail.status, second > first, others], ['blocked', true, []], bump);
    assert.match(await handleTriageTap({ db, redactor, workbench }, { eventId: second, optionIndex: 0 }) ?? '', /Moved to Ready/, bump);
    assert.equal(live.detail.status, 'ready', bump);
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
    assert.equal(isOpenTriageQuestion(db, { eventId: id, ticket: 'POUR-4' }), true, 'BULLPEN-742: a refused tap is no answer');
    assert.equal(calls.comments.length, 2, 'BULLPEN-742: the second tap is refused aloud, not ignored');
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
    payload: { ticket: 'POUR-4', action: 'blocked', question: PROVENANCE_QUESTION, recommended: { option: 'Yes', reason: 'Reason.' }, options: PROVENANCE_OPTIONS, provenance: true },
  });
  await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db) }, { eventId: id, optionIndex: 0 });
  assert.deepEqual(calls.updates, []);
  assert.equal(calls.comments.length, 1);
});

test('BULLPEN-198: "Start now" starts the ticket in code only when the heartbeat\'s own check admits it, and always replies', async () => {
  const pour: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'o/r', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };
  const base = { project: 'overpour', ticket: 'POUR-4', title: 't', priority: 2, directiveId: 0 };
  const started: Started = { ok: true, directiveId: 0, runId: 'r1' };
  const request = { project: 'overpour', ticket: 'POUR-4', directiveId: 0, priority: 2, autonomous: false };
  const queued = 'It stays in the queue for the heartbeat.';
  const cases: ReadonlyArray<readonly [ReadyCandidate[] | Error, Started, string, unknown[]]> = [
    [[{ ...base, verdict: 'admissible' }], started, 'POUR-4 started (run r1).', [request]],
    [[{ ...base, verdict: 'capped' }], started, 'POUR-4 started (run r1).', [request]],
    [[{ ...base, verdict: 'admissible', start: { fingerprint: 'f', status: 'approved' } }], started, 'POUR-4 started (run r1).', [{ ...request, approvedFingerprint: 'f' }]],
    [[{ ...base, verdict: 'refused', reason: EXTERNAL_UNAPPROVED_REASON }], started, `POUR-4 was not started now: ${EXTERNAL_UNAPPROVED_REASON}. ${queued}`, []],
    [[], started, `POUR-4 was not started now: overpour is busy or cannot start work right now. ${queued}`, []],
    [[{ ...base, verdict: 'admissible' }], { ok: false, reason: 'repo_busy' }, `POUR-4 was not started now: repo_busy. ${queued}`, [request]],
    [new Error('Workbench 503'), started, `POUR-4 was not started now (Workbench 503). ${queued}`, []],
  ];
  for (const [candidates, result, reply, expected] of cases) {
    const { db, calls } = setup();
    const notices: Notice[] = [];
    const dispatched: unknown[] = [];
    const supervisor = { dispatch: async (input: unknown): Promise<Started> => { dispatched.push(input); return result; } };
    const startNow = (ticket: { id: string; projectId: string }): Promise<string> => startApprovedTicket({
      projects: [pour], supervisor, candidates: async () => { if (candidates instanceof Error) throw candidates; return candidates; },
    }, ticket);
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true);
    const notifier = { notify: async (notice: Notice): Promise<'sent'> => { notices.push(notice); return 'sent'; } };
    await createTriageTapHandler({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db), notifier, startNow })({ eventId: id, optionIndex: 1 });
    assert.equal(notices[1]?.text, reply);
    assert.deepEqual(dispatched, expected, reply);
  }
});

test('BULLPEN-711: a tap or typed yes on a question waiting on Kevin sends what he chose or typed, with that message id', async () => {
  const waits = [{ resolutionOwner: 'user' }, { resolutionOwner: 'agent', resolutionAction: TAP_ACTION }];
  for (const waitsOn of waits) for (const [typed, words] of [[undefined, 'Start now'], ['yes POUR-4', 'yes POUR-4']] as const) {
    const { db, calls } = setup();
    const id = blockedEvent(db, 'POUR-4', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true);
    const blocker = { cause: 'user_input', reason: PROVENANCE_QUESTION, ...waitsOn };
    await handleTriageTap({ db, redactor: new Redactor(), workbench: fakeWorkbench(calls, db, { blocker }) }, { eventId: id, optionIndex: 1, messageId: 88, ...(typed === undefined ? {} : { typed }) });
    assert.deepEqual(calls.updates, [['POUR-4', 9, { ...READY_PATCH, off_kevin_list: { answer: { message_id: 88, words } } }]], `${words}, ${waitsOn.resolutionOwner}`);
  }
});

test("BENCH-440: an idea inbox ticket is asked about whatever its flags, and Kevin's tap approves it", async () => {
  for (const external of [undefined, false]) {
    const task = { id: 'POUR-6', project_id: 'pour', title: 'Made-up idea', status: 'blocked', version: 9, created_by: 'claude-mac', created_by_authenticated: true, source: { source: 'github', repository: 'keving3ng/workbench-intake', external } };
    const fetch = (async (): Promise<Response> => new Response(JSON.stringify(task), { status: 200 })) as typeof globalThis.fetch;
    const ticket = await createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch }).getTicket('POUR-6');
    const asked = enforceProvenance(ticket, { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } }, NO_CUTOVER);
    assert.equal(asked.action, 'blocked', String(external));
    const { db, calls } = setup();
    assert.notEqual(refuseUnapprovedExternalTicket(db, ticket, NO_CUTOVER, []), undefined, String(external));
    const id = blockedEvent(db, 'POUR-6', PROVENANCE_QUESTION, PROVENANCE_OPTIONS, true);
    const ready = { ...ticket, status: 'ready', version: 10 };
    const workbench = { ...fakeWorkbench(calls, db), updateTicket: async (): Promise<WorkbenchTicket> => ready };
    await handleTriageTap({ db, redactor: new Redactor(), workbench }, { eventId: id, optionIndex: 0 });
    assert.equal(refuseUnapprovedExternalTicket(db, ready, NO_CUTOVER, []), undefined, String(external));
  }
});
