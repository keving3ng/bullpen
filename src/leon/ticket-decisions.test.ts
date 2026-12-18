import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketBlocker, TicketState, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import {
  answerFromReply, answerFromTap, answerFromTyped, applyTicketAnswer, askNoticeRef, CODE_RUN_OPTION, createTicketAnswerHandler, HANDOFF_OPTION, openTicketAsks, planTicketAsk, resolvingOptions, unblockRefusal,
} from './ticket-decisions.js';
import { useCodeRunGrant } from '../store/code-run-grants.js';
import { grantCodeRunStart } from '../ticket-starts.js';
import { ticketFingerprint } from '../triage/approval.js';
import { createNotifier } from '../messaging/notifier.js';
import { refreshStaleAsks } from '../messaging/stale-asks.js';
import type { DecisionWorkbench, TicketAnswer, TicketDecisionDeps } from './ticket-decisions.js';
import type { TurnOrigin } from './turn-context.js';

const PROJECTS: ProjectConfig[] = [
  {
    name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'https://example.invalid/bullpen.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: 'https://example.invalid/',
  },
  {
    name: 'overpour', kind: 'code', workbenchProject: 'overpour', repo: 'https://example.invalid/overpour.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: 'https://example.invalid/',
  },
  {
    name: 'workbench', kind: 'code', workbenchProject: 'bench', repo: 'https://example.invalid/workbench.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' }, healthUrl: 'https://example.invalid/',
  } as ProjectConfig,
  { name: 'kegclaude', kind: 'docs', workbenchProject: 'agentconfig', repo: 'https://example.invalid/kegclaude.git', testCommand: [], deploy: { kind: 'none' } } as unknown as ProjectConfig,
];
const KEVIN: TurnOrigin = { kind: 'kevin_telegram', messageId: 5, text: 'x' };
const NOW = new Date('2026-12-06T09:00:00Z');
const QUESTION = 'BULLPEN-62: How should guarded runs be isolated?';
const BLOCKER_REASON = 'Which isolation for guarded runs?';
const OPTIONS = ['Dedicated Unix user', 'Container', 'Not yet'];

interface Calls {
  updates: Array<[string, number, Record<string, unknown>]>;
  comments: Array<[string, string]>;
  reads: string[];
}

interface FakeOptions {
  projectId?: string;
  status?: string;
  labels?: string[];
  blocker?: TicketBlocker | null;
  failUpdate?: boolean;
  description?: string;
}

function ticketOf(id: string, options: FakeOptions): WorkbenchTicket {
  return {
    id, projectId: options.projectId ?? 'bullpen', title: 't', description: options.description ?? 'd', acceptance: 'Tests pass.', status: options.status ?? 'blocked',
    version: 7, labels: options.labels ?? [], priority: 1, createdBy: 'human',
  };
}

function fakeWorkbench(calls: Calls, options: FakeOptions = {}): DecisionWorkbench {
  return {
    async getTicketState(id): Promise<TicketState> {
      calls.reads.push(id);
      const blocker = options.blocker === undefined ? { cause: 'user_input', reason: BLOCKER_REASON, resolutionOwner: 'user' } : options.blocker ?? undefined;
      return { ticket: ticketOf(id, options), blocker };
    },
    async updateTicket(id, version, patch): Promise<WorkbenchTicket> {
      if (options.failUpdate === true) throw new WorkbenchError('stale', 409, 'stale_version');
      calls.updates.push([id, version, patch]);
      return { ...ticketOf(id, options), status: String(patch['status']), version: version + 1 };
    },
    async comment(id, body): Promise<void> {
      calls.comments.push([id, body]);
    },
  };
}

function setup(options: FakeOptions = {}): { db: DatabaseSync; calls: Calls; deps: TicketDecisionDeps } {
  const db = openDatabase(':memory:');
  const calls: Calls = { updates: [], comments: [], reads: [] };
  return { db, calls, deps: { db, redactor: new Redactor(), projects: PROJECTS, workbench: fakeWorkbench(calls, options), now: () => NOW, grantCodeRun: (input) => grantCodeRunStart(db, input, NOW) } };
}

function storeAsk(db: DatabaseSync, overrides: Record<string, unknown> = {}, ticket = 'BULLPEN-62'): number {
  const payload = { question: QUESTION, options: OPTIONS, ticket, blockerReason: BLOCKER_REASON, resolving: resolvingOptions(OPTIONS, ticket), priority: 1, ...overrides };
  return appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', ticket, payload });
}

const decisions = (db: DatabaseSync) => listEvents(db, 0, 1000).filter((event) => event.kind === 'ticket_decision');

test('resolvingOptions leaves out hold-like, declining, deferring and keep_blocked options, whatever Leon passes', () => {
  const cases: Array<[string[], number[], string[]?]> = [
    [OPTIONS, [0, 1]],
    [['Yes', 'No'], [0]],
    [['Ship it', 'Revise first'], [0], ['revise first']],
    [['Reject', 'Decline', 'Revise first', 'Abort', 'Drop it', 'Let\'s talk', 'Need more info', 'Something else', 'Postpone', 'Maybe later'], []],
    [['Dedicated Unix user', 'Container', 'Ship it', 'Approve'], [0, 1, 2, 3]],
    // Real answers resolve; deferrals inside an answer do not.
    [['Change the default to X', 'Keep the current cache', 'Yes, but later', 'Never mind'], [0, 1]],
  ];
  for (const [options, expected, keepBlocked] of cases) assert.deepEqual(resolvingOptions(options, 'BULLPEN-62', keepBlocked), expected, options.join(' / '));
});

test('Kevin\'s tap on a ticket question moves the blocked ticket to Ready, folds the decision in and records it', async () => {
  const { db, calls, deps } = setup();
  const askId = storeAsk(db);
  const answer = answerFromTap(db, askId, 0, NOW);
  assert.ok(answer !== undefined);
  const note = await applyTicketAnswer(deps, KEVIN, answer);
  assert.match(note ?? '', /BULLPEN-62 moved to Ready/);
  assert.equal(calls.updates.length, 1);
  const [id, version, patch] = calls.updates[0] ?? [];
  assert.equal(id, 'BULLPEN-62');
  assert.equal(version, 7);
  assert.equal(patch?.['status'], 'ready');
  assert.equal(patch?.['blocker'], null);
  // Bullpen's own ticket is protected: its acceptance is never rewritten; the decision is recorded in the comment.
  assert.equal(patch?.['acceptance'], undefined);
  assert.match(note ?? '', /recorded in a comment/);
  assert.match(calls.comments[0]?.[1] ?? '', /answer "Dedicated Unix user"/);
  assert.match(calls.comments[0]?.[1] ?? '', /asked "BULLPEN-62: How should guarded runs be isolated\?"/);
  assert.match(calls.comments[0]?.[1] ?? '', /moved the ticket to Ready on Kevin's answer/);
  assert.equal(decisions(db)[0]?.payload['result'], 'ready');
  assert.equal(decisions(db)[0]?.actor, 'kevin');
});

test('a non-Kevin answer changes nothing: no Workbench call, no record', async () => {
  for (const origin of [{ kind: 'heartbeat' }, { kind: 'system' }, { kind: 'job', jobId: 1, directiveId: undefined }] as TurnOrigin[]) {
    const { db, calls, deps } = setup();
    const askId = storeAsk(db);
    const answer = answerFromTap(db, askId, 0, NOW);
    assert.ok(answer !== undefined);
    assert.equal(await applyTicketAnswer(deps, origin, answer), undefined);
    assert.equal(await createTicketAnswerHandler(deps)({ text: 'Dedicated Unix user' }, origin), undefined);
    assert.deepEqual(calls, { updates: [], comments: [], reads: [] });
    assert.equal(decisions(db).length, 0);
  }
});

test('a human-only or human-step ticket is never unblocked; the answer is only recorded', async () => {
  for (const label of ['human-only', 'Human-Step']) {
    const { db, calls, deps } = setup({ labels: [label] });
    const answer = answerFromTap(db, storeAsk(db), 0, NOW);
    assert.ok(answer !== undefined);
    const note = await applyTicketAnswer(deps, KEVIN, answer);
    assert.match(note ?? '', /not moved to Ready \(the ticket is labelled human-step or human-only\)/);
    assert.equal(calls.updates.length, 0);
    assert.equal(decisions(db)[0]?.payload['result'], 'refused');
  }
});

test('a ticket in an unmanaged project is refused: nothing is written to it', async () => {
  const { db, calls, deps } = setup({ projectId: 'elsewhere' });
  const answer = answerFromTap(db, storeAsk(db), 0, NOW);
  assert.ok(answer !== undefined);
  const note = await applyTicketAnswer(deps, KEVIN, answer);
  assert.match(note ?? '', /not in a managed project/);
  assert.deepEqual([calls.updates, calls.comments], [[], []]);
});

test('planTicketAsk refuses, without throwing, an unmanaged, unreadable or not-blocked ticket', async () => {
  const unmanaged = setup({ projectId: 'elsewhere' });
  assert.equal((await planTicketAsk(unmanaged.deps, 'X-1', 'Ok?', ['Yes', 'No'], undefined, KEVIN)).ok, false);
  assert.equal(openTicketAsks(unmanaged.db, NOW).length, 0);
  const { deps } = setup();
  const unreadable = { ...deps, workbench: { getTicketState: async (): Promise<TicketState> => { throw new WorkbenchError('not found', 404); } } };
  assert.equal((await planTicketAsk(unreadable, 'NOPE-1', 'Ok?', ['Yes', 'No'], undefined, KEVIN)).ok, false);
  const notBlocked = setup({ status: 'ready' });
  assert.equal((await planTicketAsk(notBlocked.deps, 'BULLPEN-62', 'Ok?', ['Yes', 'No'], undefined, KEVIN)).ok, false);
});

test('the blocker owner must be agent or user', async () => {
  const { db, calls, deps } = setup({ blocker: { cause: 'access_environment', reason: BLOCKER_REASON, resolutionOwner: 'human' } });
  const answer = answerFromTap(db, storeAsk(db), 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /not for the agent or Kevin to resolve/);
  assert.equal(calls.updates.length, 0);
});

test('a changed blocker or a ticket no longer blocked is not moved', async () => {
  const changed = setup({ blocker: { cause: 'user_input', reason: 'Something else?', resolutionOwner: 'user' } });
  const first = answerFromTap(changed.db, storeAsk(changed.db), 0, NOW);
  assert.ok(first !== undefined);
  assert.match(await applyTicketAnswer(changed.deps, KEVIN, first) ?? '', /blocker changed/);
  assert.equal(changed.calls.updates.length, 0);
  const ready = setup({ status: 'ready' });
  const second = answerFromTap(ready.db, storeAsk(ready.db), 0, NOW);
  assert.ok(second !== undefined);
  assert.match(await applyTicketAnswer(ready.deps, KEVIN, second) ?? '', /not blocked/);
  assert.equal(ready.calls.updates.length, 0);
});

test('a hold option is recorded but keeps the ticket blocked', async () => {
  const { db, calls, deps } = setup();
  const answer = answerFromTap(db, storeAsk(db), 2, NOW);
  assert.equal(answer?.resolves, false);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /does not resolve the blocker/);
  assert.equal(calls.updates.length, 0);
  assert.match(calls.comments[0]?.[1] ?? '', /answer "Not yet"/);
});

test('a second answer to the same question is ignored', async () => {
  const { db, calls, deps } = setup();
  const askId = storeAsk(db);
  const handler = createTicketAnswerHandler(deps);
  assert.match(await handler({ text: 'tap', askTap: { eventId: askId, optionIndex: 0 } }, KEVIN) ?? '', /moved to Ready/);
  assert.equal(await handler({ text: 'tap', askTap: { eventId: askId, optionIndex: 0 } }, KEVIN), undefined);
  assert.equal(await handler({ text: 'i approve this' }, KEVIN), undefined);
  assert.equal(calls.updates.length, 1);
});

test('a typed reply that is exactly an option answers the only open question', async () => {
  const { db, calls, deps } = setup();
  storeAsk(db);
  const note = await createTicketAnswerHandler(deps)({ text: 'dedicated unix user.' }, KEVIN);
  assert.match(note ?? '', /BULLPEN-62 moved to Ready/);
  assert.match(calls.comments[0]?.[1] ?? '', /answer "Dedicated Unix user"/);
});

test('a plain approval maps to the single resolving option; ambiguous or chatty text maps to nothing', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Ship the isolation change?', options: ['Yes', 'No'], resolving: [0] });
  assert.equal(answerFromTyped(db, 'I approve this', NOW), undefined);
  assert.equal(answerFromTyped(db, 'approve BULLPEN-62', NOW)?.answer, 'Yes');
  assert.equal(answerFromTyped(db, 'what does this change?', NOW), undefined);
  assert.equal(answerFromTyped(db, 'yes but not today', NOW), undefined);
  const multi = openDatabase(':memory:');
  storeAsk(multi);
  assert.equal(answerFromTyped(multi, 'i approve this', NOW), undefined);
});

test('with several open questions a typed reply must name the ticket', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, {}, 'BULLPEN-62');
  storeAsk(db, { question: 'BULLPEN-70: Which?', blockerReason: 'w' }, 'BULLPEN-70');
  assert.equal(answerFromTyped(db, 'Container', NOW), undefined);
  assert.equal(answerFromTyped(db, 'BULLPEN-70: Container', NOW)?.ask.ticket, 'BULLPEN-70');
});

test('a question without a ticket is never applied', async () => {
  const { db, calls, deps } = setup();
  const askId = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', payload: { question: 'Which fix?', options: ['A', 'B'] } });
  assert.equal(await createTicketAnswerHandler(deps)({ text: 'tap', askTap: { eventId: askId, optionIndex: 0 } }, KEVIN), undefined);
  assert.equal(await createTicketAnswerHandler(deps)({ text: 'A' }, KEVIN), undefined);
  assert.deepEqual(calls.reads, []);
});

test('a Workbench failure leaves the question open and is reported in the note', async () => {
  const { db, deps } = setup({ failUpdate: true });
  const askId = storeAsk(db);
  assert.match(await createTicketAnswerHandler(deps)({ text: 'tap', askTap: { eventId: askId, optionIndex: 0 } }, KEVIN) ?? '', /could not apply/);
  assert.equal(openTicketAsks(db, NOW).length, 1);
});

test('planTicketAsk names the ticket, defers P2/P3 outside Kevin\'s conversation and refuses a repeat there', async () => {
  const { db, deps } = setup();
  const p2 = { ...deps, workbench: { getTicketState: async (id: string): Promise<TicketState> => ({ ticket: { ...ticketOf(id, {}), priority: 2 }, blocker: { cause: 'user_input', reason: 'r', resolutionOwner: 'user' } }) } };
  const now = await planTicketAsk(p2, 'bullpen-62', 'Which?', ['A', 'B'], undefined, KEVIN);
  assert.ok(now.ok);
  assert.equal(now.plan.question, 'BULLPEN-62: Which?');
  assert.equal(now.plan.deferred, false);
  const later = await planTicketAsk(p2, 'BULLPEN-62', 'BULLPEN-62 which?', ['A', 'B'], undefined, { kind: 'heartbeat' });
  assert.ok(later.ok);
  assert.equal(later.plan.deferred, true);
  assert.equal(later.plan.question, 'BULLPEN-62 which?');
  // BULLPEN-78: the id comes first even when the question names it further on, where it could be dropped or misread.
  const buried = await planTicketAsk(p2, 'BULLPEN-62', 'VIVI-3 is fixed. Details: BULLPEN-62', ['A', 'B'], undefined, KEVIN);
  assert.equal(buried.ok && buried.plan.question, 'BULLPEN-62: VIVI-3 is fixed. Details: BULLPEN-62');
  // P1 outside the conversation: the urgent path sends now.
  const urgent = await planTicketAsk(deps, 'BULLPEN-62', 'Which?', ['A', 'B'], undefined, { kind: 'heartbeat' });
  assert.ok(urgent.ok);
  assert.equal(urgent.plan.deferred, false);
  storeAsk(db);
  const repeat = await planTicketAsk(deps, 'BULLPEN-62', 'Which?', ['A', 'B'], undefined, { kind: 'heartbeat' });
  assert.equal(repeat.ok, false);
});

test('BULLPEN-176: a blocked-ticket question gets the code-written hand-off button, and Kevin\'s tap on it hands the ticket off', async () => {
  const { db, calls, deps } = setup({ projectId: 'overpour' });
  const plan = await planTicketAsk(deps, 'POUR-4', 'Which?', ['A', 'B'], undefined, KEVIN);
  assert.ok(plan.ok);
  assert.deepEqual(plan.plan.options, ['A', 'B', HANDOFF_OPTION]);
  assert.deepEqual(plan.plan.payload['resolving'], [0, 1], 'the hand-off button never unblocks');
  for (const options of [[], ['A', 'B', 'C', 'D']]) {
    const full = await planTicketAsk(deps, 'POUR-4', 'Which?', options, undefined, KEVIN);
    assert.ok(full.ok && !full.plan.options.includes(HANDOFF_OPTION), `${options.length} options: no room for the button`);
  }
  const handedOff: string[] = [];
  const askId = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', ticket: 'POUR-4', payload: { ...plan.plan.payload, question: plan.plan.question, options: plan.plan.options } });
  const answer = answerFromTap(db, askId, 2, NOW);
  assert.ok(answer !== undefined);
  // Leon's own option with the same words, on a question Bullpen did not add it to, never hands off.
  const forged = answerFromTap(db, storeAsk(db, { options: [HANDOFF_OPTION, 'B'], resolving: [] }, 'POUR-5'), 0, NOW);
  assert.ok(forged !== undefined);
  const withHandoff = { ...deps, handOff: async (ticket: string): Promise<undefined> => { handedOff.push(ticket); return undefined; } };
  await applyTicketAnswer(withHandoff, KEVIN, forged);
  assert.deepEqual(handedOff, []);
  assert.equal(await applyTicketAnswer(withHandoff, { kind: 'heartbeat' }, answer), undefined, 'only Kevin\'s own turn');
  assert.match(await applyTicketAnswer(withHandoff, KEVIN, answer) ?? '', /POUR-4 handed off to Kevin's laptop agent/);
  assert.deepEqual(handedOff, ['POUR-4']);
  assert.equal(calls.updates.length, 0, 'the ticket keeps its status and blocker');
  assert.equal(decisions(db).at(-1)?.payload['result'], 'handoff');
  const labelled = setup({ projectId: 'overpour', labels: ['handoff:foreground'] });
  const asked = await planTicketAsk(labelled.deps, 'POUR-4', 'Which?', ['A', 'B'], undefined, KEVIN);
  assert.match(asked.ok ? '' : asked.reason, /handed off to Kevin's laptop agent/, 'a handed-off ticket is never asked about one by one');
});

test('unblockRefusal accepts a managed, blocked, agent-owned ticket', () => {
  const state: TicketState = { ticket: ticketOf('BULLPEN-63', {}), blocker: { cause: 'verification', reason: 'r', resolutionOwner: 'Agent' } };
  assert.equal(unblockRefusal(state, PROJECTS), undefined);
});

test('a generic reply needs the ticket id; a specific option does not count after a later turn', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Ship it?', options: ['Yes', 'No'], resolving: [0] });
  // Even right after the question, a bare "yes" could answer whatever else Leon said in that reply.
  appendEvent(db, new Redactor(), { actor: 'leon', kind: 'message', payload: { text: 'Asked you about BULLPEN-62. Also, retry overpour?' } });
  assert.equal(answerFromTyped(db, 'yes', NOW), undefined);
  const specific = openDatabase(':memory:');
  storeAsk(specific);
  assert.equal(answerFromTyped(specific, 'Container', NOW)?.answer, 'Container');
  appendEvent(specific, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'hi' } });
  assert.equal(answerFromTyped(specific, 'Container', NOW), undefined);
  // A later turn does.
  appendEvent(db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'how is overpour?' } });
  appendEvent(db, new Redactor(), { actor: 'leon', kind: 'message', payload: { text: 'Deploy of overpour finished. Want the details?' } });
  assert.equal(answerFromTyped(db, 'ok', NOW), undefined);
  assert.equal(answerFromTyped(db, 'yes', NOW), undefined);
  assert.equal(answerFromTyped(db, 'BULLPEN-62 yes', NOW)?.answer, 'Yes');
});

test('an open question (no options) is approved only by a reply naming its ticket', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Is the plan fine?', options: [], resolving: [] });
  assert.equal(answerFromTyped(db, 'sounds good', NOW), undefined);
  assert.equal(answerFromTyped(db, 'approve BULLPEN-62', NOW)?.resolves, true);
});

test('a tap on a superseded question\'s old button is ignored', () => {
  const db = openDatabase(':memory:');
  const old = storeAsk(db);
  storeAsk(db, { question: 'BULLPEN-62: Newer question?' });
  assert.equal(answerFromTap(db, old, 0, NOW), undefined);
});

test('the ticket stays Ready and the decision recorded when only the closing comment fails', async () => {
  const { db, calls, deps } = setup();
  const failing = { ...deps, workbench: { ...deps.workbench, comment: async () => { throw new WorkbenchError('down', 503); } } };
  const answer = answerFromTap(db, storeAsk(db), 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(failing, KEVIN, answer) ?? '', /moved to Ready/);
  assert.equal(calls.updates.length, 1);
  assert.equal(decisions(db)[0]?.payload['result'], 'ready');
});

test('a deferred question not yet delivered is answered by typing only with its ticket id', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Ship it?', options: ['Yes', 'No'], resolving: [0], deferred: true });
  assert.equal(answerFromTyped(db, 'ok', NOW), undefined);
  assert.equal(answerFromTyped(db, 'BULLPEN-62 ok', NOW)?.answer, 'Yes');
});

test('a blocker reason the redactor alters still matches its stored (redacted) copy', async () => {
  const secret = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789';
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(secret);
  const calls: Calls = { updates: [], comments: [], reads: [] };
  const reason = `Token ${secret} rotated?`;
  const deps: TicketDecisionDeps = { db, redactor, projects: PROJECTS, now: () => NOW, workbench: fakeWorkbench(calls, { blocker: { cause: 'user_input', reason, resolutionOwner: 'user' } }) };
  const askId = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', ticket: 'BULLPEN-62', payload: { question: 'BULLPEN-62: Rotate?', options: ['Yes', 'No'], ticket: 'BULLPEN-62', blockerReason: reason, resolving: [0] } });
  const answer = answerFromTap(db, askId, 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /moved to Ready/);
});

test('a deferred question counts as Kevin\'s last seen once the brief delivered it', () => {
  const db = openDatabase(':memory:');
  const askId = storeAsk(db, { deferred: true });
  assert.equal(answerFromTyped(db, 'Container', NOW), undefined);
  db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, 'question', ?, 1, 0, 'x')").run(new Date(Date.now() + 1000).toISOString(), `ask:${askId}`);
  assert.equal(answerFromTyped(db, 'Container', NOW)?.answer, 'Container');
});

test('outside protected projects, only Kevin\'s chosen answer is folded into the acceptance', async () => {
  const { db, calls, deps } = setup({ projectId: 'overpour' });
  const askId = storeAsk(db, { question: 'OVERPOUR-3: Which store?' }, 'OVERPOUR-3');
  const answer = answerFromTap(db, askId, 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /folded into its acceptance/);
  assert.equal(String(calls.updates[0]?.[2]['acceptance']), 'Tests pass.\n\nKevin\'s decision (Telegram, 2026-12-06): "Dedicated Unix user".');
});

test('Kevin\'s answer never unblocks a ticket of a protected project Leon cannot edit (Workbench)', async () => {
  const { db, calls, deps } = setup({ projectId: 'bench' });
  const askId = storeAsk(db, { question: 'BENCH-9: Which?' }, 'BENCH-9');
  const answer = answerFromTap(db, askId, 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /not moved to Ready \(tickets in protected project workbench/);
  assert.deepEqual(calls.updates, []);
  assert.equal(decisions(db)[0]?.payload['result'], 'refused');
});

test('BULLPEN-175: only Kevin\'s tap on the code-written code-run option grants one code run, for that ticket and the paths it names', async () => {
  const { db, calls, deps } = setup({ projectId: 'agentconfig', description: 'Replace `hooks/guard.sh` with a parsed hooks/guard.py. See https://x.test/a.py' });
  const refused = async (ticket: string, options: string[]): Promise<string> => {
    const outcome = await planTicketAsk(deps, ticket, 'q', options, undefined, KEVIN, [], true);
    return outcome.ok ? 'sent' : outcome.reason;
  };
  assert.match(await refused('AGENTCONFIG-12', ['A', 'B', 'C', 'D']), /at most 3 options/);
  deps.workbench = fakeWorkbench(calls, { projectId: 'overpour' });
  assert.match(await refused('OVERPOUR-3', ['Not yet']), /protected docs-only project/);
  deps.workbench = fakeWorkbench(calls, { projectId: 'agentconfig', description: 'Replace `hooks/guard.sh` with a parsed hooks/guard.py. See https://x.test/a.py' });
  const planned = await planTicketAsk(deps, 'AGENTCONFIG-12', 'Needs code. Allow it?', ['Not yet'], undefined, KEVIN, [], true);
  assert.ok(planned.ok);
  assert.deepEqual(planned.plan.options, ['Not yet', CODE_RUN_OPTION, HANDOFF_OPTION]);
  assert.match(planned.plan.question, /lets its next run alone change code under: hooks\/guard\.sh, hooks\/guard\.py\.$/, 'Kevin sees the paths he grants');
  const askId = storeAsk(db, { ...planned.plan.payload, options: planned.plan.options }, 'AGENTCONFIG-12');
  // Leon writing the same label himself grants nothing: the protected guard stands.
  const forged = storeAsk(db, { options: [CODE_RUN_OPTION, 'Not yet'], resolving: [0] }, 'AGENTCONFIG-13');
  const tap = (eventId: number, index: number): TicketAnswer => {
    const answer = answerFromTap(db, eventId, index, NOW);
    assert.ok(answer !== undefined);
    return answer;
  };
  assert.match(await applyTicketAnswer(deps, KEVIN, tap(forged, 0)) ?? '', /not moved to Ready \(tickets in protected project kegclaude/);
  assert.equal(calls.updates.length, 0);
  const note = await applyTicketAnswer(deps, KEVIN, tap(askId, 1));
  assert.match(note ?? '', /AGENTCONFIG-12 moved to Ready with one code run allowed, limited to hooks\/guard\.sh, hooks\/guard\.py;/);
  assert.deepEqual(calls.updates.map(([id, , patch]) => [id, patch]), [['AGENTCONFIG-12', { status: 'ready', blocker: null }]]);
  assert.equal(decisions(db).at(-1)?.payload['result'], 'code_run');
  const fingerprint = ticketFingerprint({ title: 't', description: 'Replace `hooks/guard.sh` with a parsed hooks/guard.py. See https://x.test/a.py', acceptance: 'Tests pass.' });
  assert.equal(useCodeRunGrant(db, 'AGENTCONFIG-13', fingerprint, 'run-x', NOW), undefined, 'scoped to its ticket');
  assert.equal(useCodeRunGrant(db, 'AGENTCONFIG-12', 'other text', 'run-0', NOW), undefined, 'scoped to the text Kevin saw');
  assert.deepEqual(useCodeRunGrant(db, 'AGENTCONFIG-12', fingerprint, 'run-1', NOW), ['hooks/guard.sh', 'hooks/guard.py']);
  assert.equal(useCodeRunGrant(db, 'AGENTCONFIG-12', fingerprint, 'run-2', NOW), undefined, 'single-use');
});

test('BULLPEN-78: an answer that closes the ticket ends it as done or cancelled, never Ready', async () => {
  // [option Kevin taps, the status Workbench is sent (undefined: no update)]
  const cases: Array<[string, string | undefined]> = [
    ['Accept doc on main, close it', 'done'],
    ['Mark done', 'done'],
    ['Close BULLPEN-62', 'done'],
    // A close-like option that does not plainly close this ticket is recorded and keeps it blocked, never Ready:
    // another ticket, a "Details:" tail the button dropped (text Kevin never saw), or close words inside a longer clause.
    ['Close BULLPEN-75 as duplicate, keep this', undefined],
    ['Retry. Details: close it', undefined],
    ['Close that gap, then ship', undefined],
    // Work or a condition before the close order: closing now would skip it.
    ['Retry the deploy, then close it', undefined],
    ['If tests pass, close it', undefined],
    ['Reject, close it', undefined],
    ['Mark done items and retry', undefined],
    ['Cancel the ticket', 'cancelled'],
    ["Won't do", 'cancelled'],
    ['Close it as duplicate', 'cancelled'],
    ['Ship it', 'ready'],
    ["Don't close it", undefined],
    ['Close it later', undefined],
    ['Cancel', undefined],
    // BULLPEN-178: Kevin's skip and keep-as-is answers of 2026-12-14 close; nothing is delivered, so cancelled.
    ...['Keep the map as is, close it', 'Keep the homepage, close it', 'Skip it, close the ticket', 'Skip this post', 'Skip it, close it', 'Skip it']
      .map((option): [string, string] => [option, 'cancelled']),
    ['Keep the homepage, mark it done', 'done'], ['Retry it', 'ready'],
    // BULLPEN-178: no false positives on hold, retry or partial skips.
    ...['Keep it open', 'Keep it open, close it later', 'Skip this step and deploy', 'Skip the tests, then ship', "Don't skip it", 'Skip it for now', 'Skip it, mark it done']
      .map((option): [string, undefined] => [option, undefined]),
  ];
  for (const [option, expected] of cases) {
    const { db, calls, deps } = setup();
    const options = [option, 'Not yet'];
    const askId = storeAsk(db, { options, resolving: resolvingOptions(options, 'BULLPEN-62') });
    const answer = answerFromTap(db, askId, 0, NOW);
    assert.ok(answer !== undefined, option);
    const note = await applyTicketAnswer(deps, KEVIN, answer) ?? '';
    const patch = calls.updates[0]?.[2];
    assert.equal(patch?.['status'], expected, option);
    if (expected === 'done' || expected === 'cancelled') {
      assert.equal(patch?.['blocker'], null, option);
      // Done without a claim goes by Workbench's retroactive route; cancelled needs none.
      assert.equal(typeof patch?.['retroactive_reason'], expected === 'done' ? 'string' : 'undefined', option);
      assert.equal((patch?.['cancellation'] as { resolution?: string } | undefined)?.resolution, expected === 'cancelled' ? 'cancelled' : undefined, option);
      assert.match(note, new RegExp(`closed as ${expected}`), option);
      assert.match(calls.comments[0]?.[1] ?? '', new RegExp(`closed the ticket as ${expected} on Kevin's answer`), option);
      assert.equal(decisions(db)[0]?.payload['result'], expected, option);
    }
  }
  // A generic approval never closes: "yes BULLPEN-62" maps to nothing when the only resolving option closes.
  const generic = openDatabase(':memory:');
  storeAsk(generic, { options: ['Close it', 'Not yet'], resolving: [0] });
  assert.equal(answerFromTyped(generic, 'yes BULLPEN-62', NOW), undefined);
  assert.equal(answerFromTyped(generic, 'BULLPEN-62 close it', NOW)?.closes, 'done');
  // Leon's keep_blocked still wins: a close option he marked keep_blocked does not close.
  assert.deepEqual(resolvingOptions(['Close it', 'Cancel the ticket'], 'BULLPEN-62', ['close it']), [1]);
  // The same guards as Ready: a human-only ticket is not closed.
  const guarded = setup({ labels: ['human-only'] });
  const answer = answerFromTap(guarded.db, storeAsk(guarded.db, { options: ['Close it'], resolving: [0] }), 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(guarded.deps, KEVIN, answer) ?? '', /not closed as done \(the ticket is labelled human-step or human-only\)/);
  assert.deepEqual(guarded.calls.updates, []);
});

test('BULLPEN-178: ask_kevin\'s closing mark closes the ticket as marked, whatever the words; bad marks are refused', async () => {
  const marks = [{ option: 'Leave the map', outcome: 'cancelled' as const }, { option: 'ship it', outcome: 'done' as const }];
  for (const [index, expected] of [[0, 'cancelled'], [1, 'done'], [2, undefined]] as const) {
    const { db, calls, deps } = setup({ projectId: 'overpour' });
    const plan = await planTicketAsk(deps, 'POUR-4', 'Which?', ['Leave the map', 'Ship it', 'Not yet'], undefined, KEVIN, marks);
    assert.ok(plan.ok);
    const askId = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', ticket: 'POUR-4', payload: { ...plan.plan.payload, question: plan.plan.question, options: plan.plan.options } });
    await applyTicketAnswer(deps, KEVIN, answerFromTap(db, askId, index, NOW) ?? assert.fail());
    assert.equal(calls.updates[0]?.[2]['status'], expected, `option ${index}`);
  }
  const { db, deps } = setup({ projectId: 'overpour' });
  for (const [option, keepBlocked, reason] of [['Other', undefined, /not one of the options/], ['Ship it', ['ship it'], /both closing and keep_blocked/], ['Drop app.ts', undefined, /not be shown whole/]] as const) {
    const refused = await planTicketAsk(deps, 'POUR-4', 'Which?', ['Ship it', 'Drop app.ts'], keepBlocked, KEVIN, [{ option, outcome: 'done' }]);
    assert.match(refused.ok ? '' : refused.reason, reason, option);
  }
  // Kevin's own words in reply close too, though they read hold-like.
  assert.equal(answerFromReply(db, storeAsk(db), 'Skip it, close it', NOW)?.closes, 'cancelled');
});

test('BULLPEN-100: an unanswered ticket question is edited in place once its ticket moves on; an answered or still-waiting one is not', async () => {
  for (const [name, options, before, label] of [
    ['finished', { status: 'done' }, undefined, 'Status: done'],
    ['unblocked elsewhere', { status: 'ready' }, undefined, 'Status: ready'],
    ['still waiting', {}, undefined, undefined],
    ['blocked on something else', { blocker: { cause: 'user_input', reason: 'Another question', resolutionOwner: 'user' } }, undefined, 'Status: blocked on something else'],
    ['asked again', {}, 'supersede', 'Status: replaced by a newer question'],
    ['answered by Kevin', { status: 'ready' }, 'answer', undefined],
  ] as const) {
    const { db, calls, deps } = setup(options);
    const edits: [number, string][] = [];
    const notifier = createNotifier({ db, redactor: deps.redactor, tz: 'UTC', now: () => NOW, send: async () => [90], edit: async (id, text) => { edits.push([id, text]); } });
    const askId = storeAsk(db);
    await notifier.notify({ kind: 'question', text: QUESTION, ref: askNoticeRef(askId), buttons: [{ label: 'Container', data: `ask:${askId}:1` }] });
    if (before === 'supersede') storeAsk(db, { question: 'BULLPEN-62: Newer question?' });
    if (before === 'answer') appendEvent(db, deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket: 'BULLPEN-62', payload: { askEventId: askId } });
    await refreshStaleAsks({ db, redactor: deps.redactor, notifier, ticketState: (id) => deps.workbench.getTicketState(id), now: () => NOW });
    assert.deepEqual(edits, label === undefined ? [] : [[90, `${QUESTION}\n${label}`]], name);
    if (before === 'answer') assert.deepEqual(calls.reads, [], 'an answered question never reads its ticket');
  }
});
