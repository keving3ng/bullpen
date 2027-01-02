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
  answerFromReply, answerFromTap, answerFromTyped, applyTicketAnswer, askNoticeRef, createTicketAnswerHandler, HANDOFF_OPTION, openTicketAsks, planTicketAsk, reaskAfterComment, resolvingOptions, storedTicketAsk, TICKET_ASK_OPEN_MS, unblockRefusal,
} from './ticket-decisions.js';
import { ticketFingerprint } from '../triage/approval.js';
import { createNotifier } from '../messaging/notifier.js';
import { refreshStaleAsks } from '../messaging/stale-asks.js';
import { queueView } from '../messaging/decision-queue.js';
import type { DecisionWorkbench, TicketAnswer, TicketDecisionDeps } from './ticket-decisions.js';
import type { TurnOrigin } from './turn-context.js';
import { recordWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import { placeHold } from '../holds.js';
import { activeHold } from '../store/holds.js';
import { KEVIN_ACTION } from '../kevin-hold.js';
import { SECOND_AGENT_ACTION, SECOND_CHECK_ACTION } from '../second-agent.js';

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
  shapes: unknown[];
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
  failComment?: boolean;
  description?: string;
  kevinHeld?: true;
}

function ticketOf(id: string, options: FakeOptions): WorkbenchTicket {
  return {
    id, projectId: options.projectId ?? 'bullpen', title: 't', description: options.description ?? 'd', acceptance: 'Tests pass.', status: options.status ?? 'blocked',
    version: 7, labels: options.labels ?? [], priority: 1, createdBy: 'human',
    ...(options.kevinHeld === undefined ? {} : { kevinHeld: options.kevinHeld }),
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
    async listProjects() {
      return [{ id: 'botkit', name: 'botkit', status: 'active' }, { id: 'agentconfig', name: 'kegclaude', status: 'active' }];
    },
    async comment(id, body, shape): Promise<void> {
      if (options.failComment === true) throw new WorkbenchError('down', 503, 'unavailable');
      calls.comments.push([id, body]);
      if (shape !== undefined) calls.shapes.push(shape);
    },
  };
}

function setup(options: FakeOptions = {}): { db: DatabaseSync; calls: Calls; deps: TicketDecisionDeps } {
  const db = openDatabase(':memory:');
  const calls: Calls = { updates: [], comments: [], reads: [], shapes: [] };
  return { db, calls, deps: { db, redactor: new Redactor(), projects: PROJECTS, workbench: fakeWorkbench(calls, options), now: () => NOW } };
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
  assert.equal(patch?.['acceptance'], undefined);
  assert.match(note ?? '', /recorded in a comment/);
  assert.match(calls.comments[0]?.[1] ?? '', /answer "Dedicated Unix user"/);
  assert.match(calls.comments[0]?.[1] ?? '', /asked "BULLPEN-62: How should guarded runs be isolated\?"/);
  assert.match(calls.comments[0]?.[1] ?? '', /moved the ticket to Ready on Kevin's answer/);
  assert.deepEqual(calls.shapes, [{ type: 'note', to: 'the next agent' }], 'BULLPEN-621: Kevin\'s answer is a note');
  assert.equal(decisions(db)[0]?.payload['result'], 'ready');
  assert.equal(decisions(db)[0]?.actor, 'kevin');
});

test('BULLPEN-652: every answer Kevin gives a ticket question is recorded as his decision, closing only when it closes', async () => {
  const asked = `${QUESTION} Offered: ${OPTIONS.map((option) => `"${option}"`).join(', ')}.`;
  const cases: Array<[string, number, string[][]]> = [
    ['moved to Ready', 0, [['BULLPEN-62', asked, 'Dedicated Unix user', 'false']]],
    ['kept blocked', 2, [['BULLPEN-62', asked, 'Not yet', 'false']]],
  ];
  for (const [name, index, expected] of cases) {
    const { db, deps } = setup();
    const recorded: string[][] = [];
    deps.recordKevinDecision = async (...decision) => { recorded.push(decision.map(String)); return 'Not recorded.'; };
    const answer = answerFromTap(db, storeAsk(db), index, NOW);
    assert.ok(answer !== undefined);
    assert.match(await applyTicketAnswer(deps, KEVIN, answer) ?? '', /Not recorded\.$/, name);
    assert.deepEqual(recorded, expected, name);
  }
});

test('BULLPEN-652: a topic reply that does not say which choice he means is never recorded as his decision', async () => {
  const cases: Array<[string, string, boolean]> = [
    ['a yes against the recommendation', 'yes', false],
    ['release wording', 'BULLPEN-62 accept it', false],
    ['a question back', 'what about red?', false],
    ['an option', 'Container', true],
    ['his own words', 'paint it red instead', false],
    ['an affirmation outside the word list', 'absolutely', false],
    ['another one', 'definitely, do that', false],
    ['another one naming the ticket', 'BULLPEN-62 cool', false],
    ['a plain no', 'no', true],
  ];
  for (const [name, text, expected] of cases) {
    const { db, deps } = setup();
    const recorded: string[][] = [];
    deps.recordKevinDecision = async (...decision) => { recorded.push(decision.map(String)); return undefined; };
    const askId = storeAsk(db, { options: ['Not yet', 'Dedicated Unix user', 'Container'], resolving: [1, 2], recommended: { option: 'Not yet', reason: 'Too soon.' } });
    await createTicketAnswerHandler(deps)({ text, askReply: { eventId: askId } }, KEVIN);
    assert.equal(recorded.length === 1, expected, name);
    if (expected) assert.match(recorded[0]?.[1] ?? '', /Offered: "Not yet".* Recommended: "Not yet"\.$/, name);
  }
});

test('BULLPEN-793: a refusal in his own words is recorded word for word as his decision; one that is unclear is not, and the note says so', async () => {
  const cases: Array<[string, boolean]> = [
    ['no, keep the guard', true],
    ['No. Keep the guard', true],
    ['BULLPEN-62: no, keep the guard', true],
    ['nope - leave it alone', true],
    ['no keep the guard', true],
    ['no way', true],
    ["don't remove the guard", true],
    ['do not touch it', true],
    ['never remove the guard', true],
    ['not yet, the trial is still going', true],
    ['no, keep the guard?', false],
    ['no problem, go ahead', false],
    ['no, no objections', false],
    ['no objections', false],
    ['no, go ahead', false],
    ['no wait, yes', false],
    ["no, that's fine", false],
    ["don't wait, ship it", false],
    ["don't mind", false],
    ['never mind', false],
    ['no, not sure', false],
    ['nothing against it', false],
  ];
  for (const [text, expected] of cases) {
    const { db, calls, deps } = setup();
    const recorded: string[] = [];
    deps.recordKevinDecision = async (_ticket, _what, outcome) => { recorded.push(outcome); return undefined; };
    const note = await createTicketAnswerHandler(deps)({ text, askReply: { eventId: storeAsk(db) } }, KEVIN);
    assert.deepEqual(recorded, expected ? [text] : [], text);
    assert.deepEqual(calls.updates, [], text);
    if (calls.comments.length > 0) assert.equal(/not recorded as Kevin's decision/.test(note ?? ''), !expected, text);
  }
});

test('BULLPEN-652: an answer to a question whose blocker has since changed is not recorded as a decision', async () => {
  for (const [name, index] of [['yes', 0], ['not yet', 2]] as const) {
    const { db, deps } = setup();
    const recorded: string[][] = [];
    deps.recordKevinDecision = async (...decision) => { recorded.push(decision.map(String)); return undefined; };
    const answer = answerFromTap(db, storeAsk(db, { blockerReason: 'an older blocker' }), index, NOW);
    assert.ok(answer !== undefined);
    await applyTicketAnswer(deps, KEVIN, answer);
    assert.deepEqual(recorded, [], name);
  }
});

test('BULLPEN-652: a yes whose move to Ready fails is not recorded as a decision', async () => {
  const { db, deps } = setup();
  const recorded: string[][] = [];
  deps.recordKevinDecision = async (...decision) => { recorded.push(decision.map(String)); return undefined; };
  const failing = { ...deps, workbench: { ...deps.workbench, updateTicket: async () => { throw new WorkbenchError('conflict', 409); } } };
  const answer = answerFromTap(db, storeAsk(db), 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(failing, KEVIN, answer) ?? '', /could not apply/);
  assert.deepEqual(recorded, []);
});

test('a non-Kevin answer changes nothing: no Workbench call, no record', async () => {
  for (const origin of [{ kind: 'heartbeat' }, { kind: 'system' }, { kind: 'job', jobId: 1, directiveId: undefined }] as TurnOrigin[]) {
    const { db, calls, deps } = setup();
    const askId = storeAsk(db);
    const answer = answerFromTap(db, askId, 0, NOW);
    assert.ok(answer !== undefined);
    assert.equal(await applyTicketAnswer(deps, origin, answer), undefined);
    assert.equal(await createTicketAnswerHandler(deps)({ text: 'Dedicated Unix user' }, origin), undefined);
    assert.deepEqual(calls, { updates: [], comments: [], reads: [], shapes: [] });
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

test('BULLPEN-844: Leon cannot ask Kevin about a ticket that waits for a second agent', async () => {
  for (const [resolutionAction, said] of [[SECOND_AGENT_ACTION, /second agent on the Mac/], [SECOND_CHECK_ACTION, /second check of the live release/]] as const) {
    const { db, deps } = setup({ blocker: { cause: 'verification', reason: 'Finished.', resolutionOwner: 'agent', resolutionAction } });
    const asked = await planTicketAsk(deps, 'BULLPEN-62', 'Close it?', ['Yes', 'No'], undefined, KEVIN);
    assert.match(asked.ok ? '' : asked.reason, said);
    assert.equal(openTicketAsks(db, NOW).length, 0, resolutionAction);
  }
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

test('BULLPEN-693: a typed yes naming a question with a kept-blocked choice and no recommendation picks neither', () => {
  const { db } = setup();
  storeAsk(db, { options: ['Blue', 'Green'], resolving: [0] });
  assert.equal(answerFromTyped(db, 'yes BULLPEN-62', NOW), undefined);
  assert.equal(answerFromTyped(db, 'BULLPEN-62 Blue', NOW)?.answer, 'Blue');
});

test('a typed reply that is exactly an option answers the only open question', async () => {
  const { db, calls, deps } = setup();
  storeAsk(db);
  const note = await createTicketAnswerHandler(deps)({ text: 'dedicated unix user.' }, KEVIN);
  assert.match(note ?? '', /BULLPEN-62 moved to Ready/);
  assert.match(calls.comments[0]?.[1] ?? '', /answer "Dedicated Unix user"/);
});

test('BULLPEN-452: a typed or replied yes never picks what the recommendation is against', () => {
  const db = openDatabase(':memory:');
  const askId = storeAsk(db, { question: 'BULLPEN-62: Start it?', options: ['Not now', 'Start now'], resolving: [1], recommended: { option: 'Not now', reason: 'Reason.' } });
  assert.equal(answerFromTyped(db, 'yes BULLPEN-62', NOW), undefined);
  assert.equal(answerFromReply(db, askId, 'yes', NOW)?.closes, undefined);
  assert.equal(answerFromReply(db, askId, 'yes', NOW)?.resolves, false, 'saved, not acted on');
  for (const words of ['yes BULLPEN-62', 'approve BULLPEN-62']) assert.equal(answerFromReply(db, askId, words, NOW)?.resolves, false, words);
  const closing = storeAsk(db, { question: 'BULLPEN-63: keep it?', options: ['Close it', 'Ship it'], ticket: 'BULLPEN-63', resolving: [0, 1], recommended: { option: 'Close it', reason: 'Reason.' } }, 'BULLPEN-63');
  assert.equal(answerFromReply(db, closing, 'yes', NOW)?.resolves, false, 'a bare yes never closes on a recommendation');
  assert.equal(answerFromTyped(db, 'BULLPEN-62 Start now', NOW)?.resolves, true, 'naming the option itself still answers');
  const yesNo = storeAsk(db, { question: 'BULLPEN-64: ship?', options: ['No', 'Yes'], ticket: 'BULLPEN-64', resolving: [1], recommended: { option: 'No', reason: 'Reason.' } }, 'BULLPEN-64');
  assert.equal(answerFromTyped(db, 'yes BULLPEN-64', NOW), undefined, 'an option named Yes is still a yes');
  assert.equal(answerFromReply(db, yesNo, 'yes', NOW)?.resolves, false);
  const marked = storeAsk(db, { question: 'BULLPEN-65: enough?', options: ['Good as is', 'More work'], ticket: 'BULLPEN-65', resolving: [0, 1], closing: [{ index: 0, outcome: 'done' }], recommended: { option: 'Good as is', reason: 'Reason.' } }, 'BULLPEN-65');
  assert.equal(answerFromReply(db, marked, 'yes', NOW)?.resolves, false, 'a marked closing recommendation is not going ahead');
  for (const [n, options] of [[66, ['Do nothing', 'Build it']], [67, ['Keep the old one', 'Yes']]] as const) {
    const held = storeAsk(db, { question: `BULLPEN-${n}: which?`, options, ticket: `BULLPEN-${n}`, resolving: [0, 1], recommended: { option: options[0], reason: 'Reason.' } }, `BULLPEN-${n}`);
    assert.equal(answerFromReply(db, held, 'yes', NOW)?.resolves, false, options[0]);
    assert.equal(answerFromTyped(db, `yes BULLPEN-${n}`, NOW), undefined, options[0]);
  }
  recordWithdrawnButton(db, new Redactor(), `ask:${askId}:0`);
  assert.equal(answerFromTyped(db, 'BULLPEN-62 Start now', NOW), undefined, 'a withdrawn question takes no typed answer');
  assert.equal(answerFromReply(db, askId, 'Start now', NOW), undefined);
});

test('BULLPEN (Kevin, 24 Dec 2026): a question is not an approval, typed or in a topic reply, even when it matches the option', () => {
  const db = openDatabase(':memory:');
  const askId = storeAsk(db, { question: 'BULLPEN-62: Ship the isolation change?', options: ['Yes', 'No'], resolving: [0] });
  assert.equal(answerFromTyped(db, 'BULLPEN-62 yes?', NOW), undefined, 'typed yes? is not an answer');
  assert.equal(answerFromReply(db, askId, 'yes?', NOW)?.resolves ?? false, false, 'a topic yes? never resolves');
  assert.equal(answerFromTyped(db, 'BULLPEN-62 yes', NOW)?.answer, 'Yes', 'a plain yes still approves');
  const dedicated = storeAsk(db, { question: 'BULLPEN-62: Who runs it?', options: ['Dedicated Unix user?', 'Shared'], resolving: [0] }, 'BULLPEN-63');
  assert.equal(answerFromTyped(db, 'BULLPEN-63 Dedicated Unix user?', NOW)?.resolves, true, 'an option written with a question mark still answers');
  assert.equal(answerFromTyped(db, 'BULLPEN-63 Dedicated Unix user', NOW)?.resolves, true, 'the same option without the mark answers');
  assert.equal(answerFromReply(db, dedicated, 'Dedicated Unix user?', NOW)?.resolves, true);
  const close = storeAsk(db, { question: 'BULLPEN-64: Close it?', options: ['Yes', 'Close it'], resolving: [0] }, 'BULLPEN-64');
  const asked = answerFromReply(db, close, 'Close it?', NOW);
  assert.equal(asked?.resolves ?? false, false, 'a question to close does not resolve');
  assert.equal(asked?.closes, undefined, 'a question to close never closes the ticket');
  assert.equal(answerFromTyped(db, 'Close BULLPEN-64?', NOW)?.closes, undefined, 'a typed question to close does not close');
});

test('BULLPEN-416: a typed "no?" is a question, so it records nothing and a later yes still answers', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Ship the isolation change?', options: ['Yes', 'Later'], resolving: [0] });
  assert.equal(answerFromTyped(db, 'BULLPEN-62 no?', NOW), undefined);
  assert.equal(answerFromTyped(db, 'BULLPEN-62 yes', NOW)?.answer, 'Yes');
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

test('planTicketAsk names the ticket, defers P2/P3 outside Kevin\'s conversation and refuses a repeat there (BULLPEN-78)', async () => {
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
  const buried = await planTicketAsk(p2, 'BULLPEN-62', 'VIVI-3 is fixed. Details: BULLPEN-62', ['A', 'B'], undefined, KEVIN);
  assert.equal(buried.ok && buried.plan.question, 'BULLPEN-62: VIVI-3 is fixed. Details: BULLPEN-62');
  const urgent = await planTicketAsk(deps, 'BULLPEN-62', 'Which?', ['A', 'B'], undefined, { kind: 'heartbeat' });
  assert.ok(urgent.ok);
  assert.equal(urgent.plan.deferred, false);
  storeAsk(db);
  const repeat = await planTicketAsk(deps, 'BULLPEN-62', 'Which?', ['A', 'B'], undefined, { kind: 'heartbeat' });
  assert.equal(repeat.ok, false);
});

test('unblockRefusal accepts a managed, blocked, agent-owned ticket', () => {
  const state: TicketState = { ticket: ticketOf('BULLPEN-63', {}), blocker: { cause: 'verification', reason: 'r', resolutionOwner: 'Agent' } };
  assert.equal(unblockRefusal(state, PROJECTS), undefined);
});

test('a generic reply needs the ticket id; a specific option does not count after a later turn', () => {
  const db = openDatabase(':memory:');
  storeAsk(db, { question: 'BULLPEN-62: Ship it?', options: ['Yes', 'No'], resolving: [0] });
  appendEvent(db, new Redactor(), { actor: 'leon', kind: 'message', payload: { text: 'Asked you about BULLPEN-62. Also, retry overpour?' } });
  assert.equal(answerFromTyped(db, 'yes', NOW), undefined);
  const specific = openDatabase(':memory:');
  storeAsk(specific);
  assert.equal(answerFromTyped(specific, 'Container', NOW)?.answer, 'Container');
  appendEvent(specific, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'hi' } });
  assert.equal(answerFromTyped(specific, 'Container', NOW), undefined);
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
  const calls: Calls = { updates: [], comments: [], reads: [], shapes: [] };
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

test('BULLPEN-574: Kevin\'s closing answer closes a protected ticket, records his decision and never a security one', async () => {
  const cases: Array<[string[], string, number]> = [[[], 'cancelled', 1], [['human-step'], 'cancelled', 1], [['security'], 'refused', 0], [['security-core'], 'refused', 0]];
  for (const [labels, result, updates] of cases) {
    const { db, calls, deps } = setup({ projectId: 'bench', labels });
    const recorded: string[][] = [];
    deps.recordKevinDecision = async (...decision) => { recorded.push(decision.map(String)); return undefined; };
    const askId = storeAsk(db, { question: 'BENCH-9: Keep it off?', options: ['Cancel the ticket'], resolving: [0], closing: [{ index: 0, outcome: 'cancelled' }] }, 'BENCH-9');
    const answer = answerFromTap(db, askId, 0, NOW);
    assert.ok(answer !== undefined);
    await applyTicketAnswer(deps, KEVIN, answer);
    const label = labels.join();
    assert.equal(decisions(db)[0]?.payload['result'], result, label);
    assert.equal(calls.updates.length, updates, label);
    assert.deepEqual(recorded.map((decision) => decision[3]), [String(updates === 1)], `BULLPEN-652: ${label}`);
    assert.equal(listEvents(db, 0, 100).filter((event) => event.kind === 'ticket_closed').length, updates, label);
  }
});

test('BULLPEN-78: an answer that closes the ticket ends it as done or cancelled, never Ready', async () => {
  const cases: Array<[string, string | undefined]> = [
    ['Accept doc on main, close it', 'done'],
    ['Mark done', 'done'],
    ['Close BULLPEN-62', 'done'],
    ['Close BULLPEN-75 as duplicate, keep this', undefined],
    ['Retry. Details: close it', undefined],
    ['Close that gap, then ship', undefined],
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
    ...['Keep the map as is, close it', 'Keep the homepage, close it', 'Skip it, close the ticket', 'Skip this post', 'Skip it, close it', 'Skip it']
      .map((option): [string, string] => [option, 'cancelled']),
    ['Keep the homepage, mark it done', 'done'], ['Retry it', 'ready'],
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
      assert.equal(typeof patch?.['retroactive_reason'], expected === 'done' ? 'string' : 'undefined', option);
      assert.equal((patch?.['cancellation'] as { resolution?: string } | undefined)?.resolution, expected === 'cancelled' ? 'cancelled' : undefined, option);
      assert.match(note, new RegExp(`closed as ${expected}`), option);
      assert.match(calls.comments[0]?.[1] ?? '', new RegExp(`closed the ticket as ${expected} on Kevin's answer`), option);
      assert.equal(decisions(db)[0]?.payload['result'], expected, option);
    }
  }
  const generic = openDatabase(':memory:');
  storeAsk(generic, { options: ['Close it', 'Not yet'], resolving: [0] });
  assert.equal(answerFromTyped(generic, 'yes BULLPEN-62', NOW), undefined);
  assert.equal(answerFromTyped(generic, 'BULLPEN-62 close it', NOW)?.closes, 'done');
  assert.deepEqual(resolvingOptions(['Close it', 'Cancel the ticket'], 'BULLPEN-62', ['close it']), [1]);
  const guarded = setup({ labels: ['security'] });
  const answer = answerFromTap(guarded.db, storeAsk(guarded.db, { options: ['Close it'], resolving: [0] }), 0, NOW);
  assert.ok(answer !== undefined);
  assert.match(await applyTicketAnswer(guarded.deps, KEVIN, answer) ?? '', /not closed as done \(the ticket is labelled security/);
  assert.deepEqual(guarded.calls.updates, []);
});

test('BULLPEN-178: ask_kevin\'s closing mark closes the ticket as marked, whatever the words; bad marks are refused', async () => {
  const marks = [{ option: 'Leave the map', outcome: 'cancelled' as const }, { option: 'ship it', outcome: 'done' as const }];
  for (const [index, expected] of [[0, 'cancelled'], [1, 'done'], [2, undefined]] as const) {
    const { db, calls, deps } = setup({ projectId: 'overpour' });
    const plan = await planTicketAsk(deps, 'POUR-4', 'Which?', ['Leave the map', 'Ship it', 'Not yet'], undefined, KEVIN, marks);
    assert.ok(plan.ok);
    assert.equal(plan.plan.question, 'POUR-4: Which?\n"Leave the map" closes POUR-4 as cancelled. "Ship it" closes POUR-4 as done.');
    const askId = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', ticket: 'POUR-4', payload: { ...plan.plan.payload, question: plan.plan.question, options: plan.plan.options } });
    await applyTicketAnswer(deps, KEVIN, answerFromTap(db, askId, index, NOW) ?? assert.fail());
    assert.equal(calls.updates[0]?.[2]['status'], expected, `option ${index}`);
  }
  const { db, deps } = setup({ projectId: 'overpour' });
  for (const [option, keepBlocked, reason] of [['Other', undefined, /not one of the options/], ['Ship it', ['ship it'], /both closing and keep_blocked/], ['Drop app.ts', undefined, /not be shown whole/],
    ['Cancel it', undefined, /says to close as cancelled, not done/], ['Not yet', undefined, /reads as a hold/]] as const) {
    const refused = await planTicketAsk(deps, 'POUR-4', 'Which?', ['Ship it', 'Drop app.ts', 'Cancel it', 'Not yet'], keepBlocked, KEVIN, [{ option, outcome: 'done' }]);
    assert.match(refused.ok ? '' : refused.reason, reason, option);
  }
  assert.equal(answerFromReply(db, storeAsk(db), 'Skip it, close it', NOW)?.closes, 'cancelled');
});

test('BULLPEN-100: an unanswered ticket question is edited in place once its ticket moves on; an answered or still-waiting one is not', async () => {
  for (const [name, options, before, label] of [
    ['finished', { status: 'done' }, undefined, 'Withdrawn: ticket done'],
    ['finished, asked in a project topic', { status: 'cancelled' }, 'topic', 'Withdrawn: ticket cancelled'],
    ['unblocked elsewhere', { status: 'ready' }, undefined, 'Withdrawn: ticket ready'],
    ['still waiting', {}, undefined, undefined],
    ['blocked on something else', { blocker: { cause: 'user_input', reason: 'Another question', resolutionOwner: 'user' } }, undefined, 'Withdrawn: blocked on something else'],
    ['asked again', {}, 'supersede', 'Withdrawn: replaced by a newer question'],
    ['answered by Kevin', { status: 'ready' }, 'answer', undefined],
  ] as const) {
    const { db, calls, deps } = setup(options);
    const edits: [number, string, string?][] = [];
    const notifier = createNotifier({
      db, redactor: deps.redactor, tz: 'UTC', now: () => NOW, send: async () => [90], decisionQueue: true, topicReady: async () => true,
      edit: async (id, text, opts) => { edits.push(opts.topic === undefined ? [id, text] : [id, text, opts.topic]); },
    });
    const askId = storeAsk(db);
    await notifier.notify({ kind: 'question', text: QUESTION, ref: askNoticeRef(askId), buttons: [{ label: 'Container', data: `ask:${askId}:1` }], ...(before === 'topic' ? { topic: 'bullpen' } : {}) });
    if (before === 'supersede') storeAsk(db, { question: 'BULLPEN-62: Newer question?' });
    if (before === 'answer') appendEvent(db, deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket: 'BULLPEN-62', payload: { askEventId: askId } });
    await refreshStaleAsks({ db, redactor: deps.redactor, notifier, ticketState: (id) => deps.workbench.getTicketState(id), now: () => NOW });
    assert.deepEqual(edits, label === undefined ? [] : [[90, `${QUESTION}\n${label}`, ...(before === 'topic' ? ['bullpen'] : [])]], name);
    if (before === 'answer') assert.deepEqual(calls.reads, [], 'an answered question never reads its ticket');
    if (label !== undefined && before !== 'topic') assert.equal(queueView(db, NOW).open.length, 0, `${name}: the withdrawn question no longer holds the queue`);
  }
});

test('BULLPEN-199: "Let runs there change code" switches an unprotected docs project to code; kegclaude and other answers do not', async () => {
  const cases: Array<[string, string, ProjectConfig['kind']]> = [
    ['notes', 'Let runs there change code', 'code'],
    ['notes', 'Container', 'docs'],
    ['agentconfig', 'Let runs there change code', 'docs'],
  ];
  for (const [projectId, option, expected] of cases) {
    const label = `${projectId} / ${option}`;
    const notes = { name: 'sample-notes', kind: 'docs', workbenchProject: 'notes', repo: 'https://example.invalid/notes.git', testCommand: [], deploy: { kind: 'none' } } as ProjectConfig;
    const kegclaude = { ...PROJECTS[3] } as ProjectConfig;
    const projects = [...PROJECTS.slice(0, 3), kegclaude, notes];
    const { db, calls, deps } = setup({ projectId });
    const ticket = projectId === 'notes' ? 'NOTES-4' : 'AGENTCONFIG-4';
    const askId = storeAsk(db, { options: [option, 'Not yet'], resolving: [0] }, ticket);
    const answer = answerFromTap(db, askId, 0, NOW);
    assert.ok(answer !== undefined, label);
    await applyTicketAnswer({ ...deps, projects }, KEVIN, answer);
    assert.equal((projectId === 'notes' ? notes : kegclaude).kind, expected, label);
    const row = db.prepare('SELECT project FROM project_lifecycles WHERE project != ?').all('tv-but-better');
    assert.equal(row.length, expected === 'code' ? 1 : 0, label);
    if (projectId === 'notes') assert.equal(calls.updates[0]?.[2]['status'], 'ready', label);
    if (expected === 'code') {
      const recorded = db.prepare('SELECT blocker FROM project_lifecycles WHERE project = ?').get('sample-notes');
      assert.equal(recorded?.['blocker'], storedTicketAsk(db, askId)?.blockerReason, `BULLPEN-374: ${label} records the answered blocker`);
      assert.equal(typeof recorded?.['blocker'], 'string', label);
    }
    assert.equal(/may change code and tests/.test(calls.comments[0]?.[1] ?? ''), expected === 'code', label);
  }
});

test('BULLPEN-368: a failed ticket update leaves the docs project unswitched, and the retried answer names the lifecycle switch', async () => {
  const notes = { name: 'sample-notes', kind: 'docs', workbenchProject: 'notes', repo: 'https://example.invalid/notes.git', testCommand: [], deploy: { kind: 'none' } } as ProjectConfig;
  const projects = [...PROJECTS, notes];
  const { db, calls, deps } = setup({ projectId: 'notes' });
  const failing = fakeWorkbench(calls, { projectId: 'notes', failUpdate: true });
  const askId = storeAsk(db, { options: ['Let runs there change code', 'Not yet'], resolving: [0] }, 'NOTES-4');
  const lifecycleRows = (): unknown[] => db.prepare('SELECT requeued_at FROM project_lifecycles WHERE project = ?').all(notes.name);

  const firstTry = answerFromTap(db, askId, 0, NOW);
  assert.ok(firstTry !== undefined);
  const failedNote = await applyTicketAnswer({ ...deps, projects, workbench: failing }, KEVIN, firstTry);
  assert.match(failedNote ?? '', /could not apply/);
  assert.equal(notes.kind, 'docs', 'the project is not switched when the ticket update fails');
  assert.deepEqual(lifecycleRows(), [], 'no lifecycle row (so no requeued_at) is written when the ticket update fails');

  const retry = answerFromTap(db, askId, 0, NOW);
  assert.ok(retry !== undefined);
  await applyTicketAnswer({ ...deps, projects }, KEVIN, retry);
  assert.equal(notes.kind, 'code');
  assert.equal(lifecycleRows().length, 1);
  assert.match(calls.comments.at(-1)?.[1] ?? '', /sample-notes runs now follow the normal code lifecycle and may change code and tests/);
});

test('BULLPEN-361: a question saved as a comment is asked again only while it is the latest question and not too old', () => {
  const tooOld = new Date(Date.now() + TICKET_ASK_OPEN_MS * 2);
  for (const [name, superseded, now] of [['open', false, new Date()], ['superseded', true, new Date()], ['too old', false, tooOld]] as const) {
    const { db } = setup();
    const askId = storeAsk(db);
    appendEvent(db, new Redactor(), { actor: 'kevin', kind: 'ticket_decision', ticket: 'BULLPEN-62', payload: { askEventId: askId, result: 'recorded' } });
    if (superseded) storeAsk(db);
    assert.equal(reaskAfterComment(db, new Redactor(), askId, now) !== undefined, name === 'open', name);
  }
});

test('BULLPEN-361: a typed plain no naming the ticket never resolves or approves it', async () => {
  for (const options of [[], ['Yes', 'Later']]) {
    const { db, calls, deps } = setup();
    storeAsk(db, { options, resolving: resolvingOptions(options, 'BULLPEN-62') });
    await createTicketAnswerHandler(deps)({ text: 'BULLPEN-62 no' }, KEVIN);
    assert.deepEqual(calls.updates, [], JSON.stringify(options));
  }
});

test('BULLPEN-361: a typed yes that is a question never resolves the ticket', async () => {
  for (const text of ['BULLPEN-62 yes?', 'BULLPEN-62 ok?']) {
    const { db, calls, deps } = setup();
    storeAsk(db, { options: [], resolving: [] });
    await createTicketAnswerHandler(deps)({ text }, KEVIN);
    assert.deepEqual(calls.updates, [], text);
  }
});

function answerElsewhere(db: DatabaseSync, deps: TicketDecisionDeps, option: string, ticket = 'AGENTCONFIG-7'): Promise<string | undefined> {
  const answer = answerFromTap(db, storeAsk(db, { options: [option, 'Not yet'], resolving: [] }, ticket), 0, NOW);
  assert.ok(answer, option);
  return applyTicketAnswer(deps, KEVIN, answer);
}

test('BULLPEN-434: "File it in <project>" holds the ticket where it is and says plainly when Bullpen cannot file there', async () => {
  const cases = [
    ['File it in botkit instead', /^botkit is not a Bullpen project, so it cannot be filed there\. AGENTCONFIG-7 is on hold.*Tell Kevin/],
    ['File it in overpour', /^AGENTCONFIG-7 is on hold.*File it in overpour with create_ticket/],
    ['File it in bench', /^AGENTCONFIG-7 is on hold.*File it in workbench with create_ticket/],
  ] as const;
  for (const [option, expected] of cases) {
    const { db, calls, deps } = setup({ projectId: 'agentconfig' });
    assert.match(await answerElsewhere(db, deps, option) ?? '', expected);
    assert.equal(activeHold(db, 'AGENTCONFIG-7', NOW)?.setBy, 'leon', option);
    assert.deepEqual(calls.updates, [], option);
  }
});

test('BULLPEN-434: no hold when "File it in" names the ticket\'s own project or no known project', async () => {
  for (const [option, projectId] of [['File it in kegclaude', 'agentconfig'], ['File it in agentconfig', 'agentconfig'], ['File it in bench', 'bench'], ['File it in morning', 'agentconfig']] as const) {
    const { db, deps } = setup({ projectId });
    await answerElsewhere(db, deps, option);
    assert.equal(activeHold(db, 'AGENTCONFIG-7', NOW), undefined, option);
  }
});

test('BULLPEN-434: a later "Build it here" lifts the hold this put on, and no other hold', async () => {
  for (const actor of [undefined, 'kevin', 'leon'] as const) {
    const { db, deps } = setup({ projectId: 'agentconfig' });
    if (actor !== undefined) placeHold(db, new Redactor(), { ticket: 'AGENTCONFIG-7', reason: 'wait for me', actor, until: undefined, now: NOW });
    await answerElsewhere(db, deps, 'File it in botkit instead');
    await answerElsewhere(db, deps, 'Build it here');
    assert.equal(activeHold(db, 'AGENTCONFIG-7', NOW)?.reason, actor === undefined ? undefined : 'wait for me', String(actor));
  }
});

test('BULLPEN-434: a Workbench failure after the hold does not claim nothing changed', async () => {
  const { db, deps } = setup({ projectId: 'agentconfig', failComment: true });
  const note = await answerElsewhere(db, deps, 'File it in botkit instead') ?? '';
  assert.match(note, /Workbench 503.*the ticket is on hold/);
  assert.doesNotMatch(note, /nothing/);
});

test('BULLPEN-176: a blocked-ticket question gets the hand-off button from code, and only Kevin\'s tap on that button hands the ticket off', async () => {
  const { db, calls, deps } = setup();
  const planned = await planTicketAsk(deps, 'BULLPEN-62', 'Which?', OPTIONS, undefined, KEVIN);
  assert.ok(planned.ok);
  assert.deepEqual(planned.plan.options, [...OPTIONS, HANDOFF_OPTION]);
  assert.deepEqual(planned.plan.payload['resolving'], [0, 1], 'it never moves the ticket to Ready');
  const open = await planTicketAsk(deps, 'BULLPEN-62', 'What next?', [], undefined, KEVIN);
  assert.ok(open.ok && open.plan.options.length === 0, 'an open question stays open');
  const handedOff: string[] = [];
  deps.handOff = async (ticket) => { handedOff.push(ticket); return undefined; };
  const offered = { options: planned.plan.options, offersHandoff: true };
  const cases = [
    ['Leon wrote the option himself', storeAsk(db, { options: planned.plan.options }), KEVIN, []],
    ['a system turn', storeAsk(db, offered), { kind: 'system' }, []],
    ['the blocker changed', storeAsk(db, { ...offered, blockerReason: 'another' }), KEVIN, []],
    ['Kevin taps it', storeAsk(db, offered), KEVIN, ['BULLPEN-62']],
  ] as const;
  for (const [name, askId, origin, expected] of cases) {
    const answer = answerFromTap(db, askId, 3, NOW) ?? { ask: storedTicketAsk(db, askId), source: 'tap', answer: HANDOFF_OPTION, resolves: false };
    assert.ok(answer.ask !== undefined, name);
    await applyTicketAnswer(deps, origin, answer as TicketAnswer);
    assert.deepEqual(handedOff, expected, name);
  }
  assert.deepEqual(calls.updates, [], 'the blocker and status stay');
  assert.equal(decisions(db).at(-1)?.payload['result'], 'handed_off');
  const labelled = setup({ labels: ['handoff:foreground'] });
  const refused = await planTicketAsk(labelled.deps, 'BULLPEN-62', 'Which?', OPTIONS, undefined, KEVIN);
  assert.match(refused.ok ? '' : refused.reason, /hand-off list/);
  assert.match(unblockRefusal(await labelled.deps.workbench.getTicketState('BULLPEN-62'), PROJECTS) ?? '', /handed off/);
});

test('BULLPEN-711: Kevin\'s answer goes with the write that takes the ticket off his list: the button label on a tap, his whole message when typed', async () => {
  const cases: Array<[string, TurnOrigin, number, string]> = [
    ['tap', { kind: 'kevin_telegram', messageId: 31, text: 'Kevin tapped option 2 of a question you asked him.', tapped: true }, 1, 'Container'],
    ['typed', { kind: 'kevin_telegram', messageId: 32, text: 'BULLPEN-62: container' }, 1, 'BULLPEN-62: container'],
    ['closing tap', { kind: 'kevin_telegram', messageId: 33, text: 'x', tapped: true }, 0, 'Cancel it'],
  ];
  for (const [name, origin, index, words] of cases) {
    const { db, calls, deps } = setup();
    const options = name === 'closing tap' ? ['Cancel it', 'Keep'] : OPTIONS;
    const askId = storeAsk(db, { options, resolving: resolvingOptions(options, 'BULLPEN-62') });
    const answer = answerFromTap(db, askId, index, NOW);
    assert.ok(answer !== undefined, name);
    await applyTicketAnswer(deps, origin, answer);
    assert.deepEqual(calls.updates[0]?.[2]['off_kevin_list'], { answer: { message_id: origin.kind === 'kevin_telegram' ? origin.messageId : 0, words } }, name);
  }
});

test('BULLPEN-711: a forwarded message is not Kevin\'s own words, so it takes nothing off his list', async () => {
  const { db, calls, deps } = setup();
  const answer = answerFromTap(db, storeAsk(db), 1, NOW);
  assert.ok(answer !== undefined);
  assert.equal(await applyTicketAnswer(deps, { kind: 'kevin_telegram', messageId: 34, text: 'container', forwarded: true }, answer), undefined);
  assert.deepEqual(calls.updates, []);
});

test('BULLPEN-711: an answer on a ticket the agent was to resolve sends no off_kevin_list', async () => {
  const { db, calls, deps } = setup({ blocker: { cause: 'user_input', reason: BLOCKER_REASON, resolutionOwner: 'agent' } });
  const answer = answerFromTap(db, storeAsk(db), 0, NOW);
  assert.ok(answer !== undefined);
  await applyTicketAnswer(deps, KEVIN, answer);
  assert.equal(calls.updates.length, 1);
  assert.equal('off_kevin_list' in (calls.updates[0]?.[2] ?? {}), false);
});

test('BULLPEN-711: an answer on a stop or hold kept under the agent\'s name for Kevin still sends his words', async () => {
  const agentBlocker = { cause: 'user_input', reason: BLOCKER_REASON, resolutionOwner: 'agent' };
  const cases: Array<[string, Parameters<typeof setup>[0]]> = [
    ['marked blocker', { blocker: { ...agentBlocker, resolutionAction: KEVIN_ACTION } }],
    ['recorded hold', { blocker: agentBlocker, kevinHeld: true }],
  ];
  for (const [name, options] of cases) {
    const { db, calls, deps } = setup(options);
    const answer = answerFromTap(db, storeAsk(db), 1, NOW);
    assert.ok(answer !== undefined, name);
    await applyTicketAnswer(deps, { kind: 'kevin_telegram', messageId: 35, text: 'x', tapped: true }, answer);
    assert.deepEqual(calls.updates.map((update) => update[2]['off_kevin_list']), [{ answer: { message_id: 35, words: 'Container' } }], name);
  }
});

test('BULLPEN-711: a typed answer reaches off_kevin_list redacted and within Workbench\'s limit', async () => {
  const { db, calls, deps } = setup();
  const secret = 'super-secret-token-value';
  deps.redactor.register(secret);
  const askId = storeAsk(db);
  const answer = answerFromTap(db, askId, 1, NOW);
  assert.ok(answer !== undefined);
  await applyTicketAnswer(deps, { kind: 'kevin_telegram', messageId: 34, text: `container ${secret} ${'x'.repeat(5000)}` }, answer);
  const { words } = (calls.updates[0]?.[2]['off_kevin_list'] as { answer: { words: string } }).answer;
  assert.match(words, /^container \[redacted\] x+$/);
  assert.equal(words.length, 4096);
});
