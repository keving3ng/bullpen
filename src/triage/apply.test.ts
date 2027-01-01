import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchQuestionClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { KevinQuestion } from '../blockers/format.js';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import { applyDecision, cleanAcceptance, cleanDecision, FOLLOW_UP_MARKER, READING_LIST_MARKER, TRIAGE_ACCEPTANCE_MARKER, triageComment, triagePatch } from './apply.js';
import type { TriageWorkbench } from './apply.js';
import { validateDecision } from './decision.js';
import type { TriageDecision } from './decision.js';

const IDENTITY = (text: string): string => text;

function task(overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id: 'POUR-5', projectId: 'pour', title: 'Add CSV export', description: 'd', acceptance: '', status: 'needs_spec', version: 4, labels: [],
    priority: 1, createdAt: 100, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

interface FakeWorkbench extends TriageWorkbench {
  updates: Array<{ id: string; version: number; patch: Record<string, unknown> }>;
  comments: Array<{ id: string; body: string }>;
}

function fakeWorkbench(options: { updateError?: Error; commentError?: Error } = {}): FakeWorkbench {
  const fake: FakeWorkbench = {
    updates: [],
    comments: [],
    async updateTicket(id, version, patch): Promise<WorkbenchTicket> {
      if (options.updateError !== undefined) throw options.updateError;
      fake.updates.push({ id, version, patch });
      return task({ version: version + 1 });
    },
    async getTicket(): Promise<WorkbenchTicket> {
      return task({ version: 5 });
    },
    async claim(): Promise<{ claimToken: string; ticket: WorkbenchTicket }> {
      return { claimToken: 'claim-1', ticket: task() };
    },
    async release(): Promise<void> {},
    async comment(id, body): Promise<void> {
      if (options.commentError !== undefined) throw options.commentError;
      fake.comments.push({ id, body });
    },
  };
  return fake;
}

const READY: TriageDecision = { action: 'ready', fields: { acceptance: 'Exports a CSV', workType: undefined, addDependsOn: ['POUR-1'] } };
const BLOCKED: TriageDecision = {
  action: 'blocked', fields: { acceptance: undefined, workType: 'research', addDependsOn: [], complexity: 4 }, question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'], provenance: false,
};
const DUPLICATE: TriageDecision = { action: 'duplicate', duplicateOf: 'POUR-1' };

test('ready: status ready, marked acceptance, dependencies merged with the existing ones, never priority', () => {
  const patch = triagePatch(task({ dependsOn: ['POUR-0'] }), READY, IDENTITY);
  assert.deepEqual(patch, { status: 'ready', blocker: null, acceptance: `${TRIAGE_ACCEPTANCE_MARKER}\nExports a CSV`, depends_on: ['POUR-0', 'POUR-1'] });
  assert.equal('priority' in patch, false);
});

test('BENCH-309: a question for Kevin is ready to claim but labelled so nothing dispatches it before it is asked; BULLPEN-233: complexity written', () => {
  assert.deepEqual(triagePatch(task(), BLOCKED, IDENTITY), { status: 'ready', blocker: null, work_type: 'research', complexity: 4, labels: ['question-pending'] });
  assert.equal(hasWorkbenchHoldLabel(['question-pending']), true);
});

test('BENCH-309: when even the fallback write fails, the pending label stays on the ticket', async () => {
  const workbench = fakeWorkbench();
  const write = workbench.updateTicket;
  workbench.claim = async () => { throw new TypeError('fetch failed'); };
  workbench.updateTicket = async (id, version, patch) => {
    if (patch['status'] === 'blocked') throw new WorkbenchError('down', 0);
    return write(id, version, patch);
  };
  assert.equal((await applyDecision(workbench, task(), BLOCKED, IDENTITY, fakeQuestions())).kind, 'failed');
  assert.deepEqual(workbench.updates.map((update) => update.patch['labels']), [['question-pending']]);
});

function tapBlockerOf(patch: Record<string, unknown>): unknown {
  const { check_after: checkAfter, ...blocker } = patch['blocker'] as Record<string, unknown>;
  assert.equal(typeof checkAfter, 'number');
  return blocker;
}

test('BENCH-309: an outside ticket waits for Kevin\'s tap under an agent-owned blocker; the gate is not loosened', () => {
  const patch = triagePatch(task(), { ...BLOCKED, provenance: true }, IDENTITY);
  assert.equal(patch['status'], 'blocked');
  assert.deepEqual(tapBlockerOf(patch), { cause: 'user_input', reason: 'Postgres or SQLite?', resolution: { owner: 'agent', action: 'Waits for Kevin\'s tap on the triage question' } });
});

function fakeQuestions(refusal?: Error): WorkbenchQuestionClient & { filed: Array<{ id: string; claimToken: string; question: KevinQuestion }> } {
  const filed: Array<{ id: string; claimToken: string; question: KevinQuestion }> = [];
  return {
    filed,
    async fileQuestion(id, claimToken, question) {
      if (refusal !== undefined) throw refusal;
      filed.push({ id, claimToken, question });
    },
  };
}

test('BENCH-309: a question for Kevin is filed as a Workbench question under a claim, with the recommendation among the options', async () => {
  const workbench = fakeWorkbench();
  const questions = fakeQuestions();
  const outcome = await applyDecision(workbench, task(), BLOCKED, IDENTITY, questions);
  assert.equal(outcome.kind === 'applied' && outcome.asked, 'filed');
  assert.deepEqual(questions.filed, [{ id: 'POUR-5', claimToken: 'claim-1', question: {
    what: 'Postgres or SQLite?', why: 'Triage could not settle this from the ticket. It recommends Postgres: Reason.', recommendation: 'Postgres', kind: 'hands_on', options: ['Postgres', 'SQLite'], proceeds: [],
  } }]);
  assert.match(workbench.comments[0]?.body ?? '', /asked Kevin/);
});

for (const [name, decision, refusal, claimRefused, asked, labels] of [
  ['the server refuses the question', BLOCKED, new WorkbenchError('This question was withdrawn', 409), false, 'parked', ['triage-undecided']],
  ['there is no recommendation', { ...BLOCKED, recommended: undefined }, undefined, false, undefined, undefined],
  ['there is one option only', { ...BLOCKED, options: ['Postgres'] }, undefined, false, undefined, undefined],
  ['the ticket cannot be claimed', BLOCKED, undefined, true, 'tapped', []],
  ['filing fails with something other than a Workbench refusal', BLOCKED, new TypeError('boom'), false, 'parked', ['triage-undecided']],
] as const) {
  test(`BENCH-309: when ${name}, the ticket is ${asked ?? 'blocked for a tap'} under an agent-owned blocker and no user blocker is written`, async () => {
    const workbench = fakeWorkbench();
    if (claimRefused) workbench.claim = async () => { throw new TypeError('fetch failed'); };
    const outcome = await applyDecision(workbench, task(), decision as TriageDecision, IDENTITY, fakeQuestions(refusal));
    assert.equal(outcome.kind === 'applied' && outcome.asked, asked);
    const last = workbench.updates.at(-1)?.patch;
    assert.equal(last?.['status'], 'blocked');
    assert.equal((last?.['blocker'] as { resolution: { owner: string } }).resolution.owner, 'agent');
    assert.deepEqual(last?.['labels'], labels);
  });
}

for (const [name, proceeds, outcome, asked] of [
  ['with an option that goes ahead releases the claim and stays in Ready', ['Postgres'], 'Postgres', 'answered'],
  ['with an option that does not go ahead is parked', ['SQLite'], 'Postgres', 'parked'],
  ['with wording that stops the work is parked', ['Do not migrate'], 'Do not migrate', 'parked'],
] as const) {
  test(`BENCH-309: a question Kevin already answered ${name}`, async () => {
    const workbench = fakeWorkbench();
    const released: string[] = [];
    workbench.release = async (id) => { released.push(id); };
    const decision = { ...BLOCKED, options: ['Postgres', 'SQLite', 'Do not migrate'], proceeds: [...proceeds] } as TriageDecision;
    const result = await applyDecision(workbench, task(), decision, IDENTITY, fakeQuestions(new WorkbenchError(`Kevin already decided this: ${outcome}`, 409)));
    assert.equal(result.kind === 'applied' && result.asked, asked);
    assert.deepEqual(released, asked === 'answered' ? ['POUR-5'] : []);
    assert.equal(workbench.updates.at(-1)?.patch['status'], asked === 'answered' ? undefined : 'blocked');
  });
}

test('BENCH-309: nothing is written after filing, because Workbench refuses agent writes while the question is open', async () => {
  const workbench = fakeWorkbench();
  const questions = fakeQuestions();
  const write = workbench.updateTicket;
  workbench.updateTicket = async (id, version, patch) => {
    if (questions.filed.length > 0) throw new WorkbenchError('a question is open', 409);
    return write(id, version, patch);
  };
  const outcome = await applyDecision(workbench, task(), BLOCKED, IDENTITY, questions);
  assert.equal(outcome.kind === 'applied' && outcome.asked, 'filed');
});

test('BENCH-309: an already-ready ticket with a question is still filed, held from dispatch until then', async () => {
  const workbench = fakeWorkbench();
  const questions = fakeQuestions();
  const outcome = await applyDecision(workbench, task({ status: 'ready' }), { ...BLOCKED, kind: 'product_direction', proceeds: ['SQLite'] } as TriageDecision, IDENTITY, questions);
  assert.equal(outcome.kind === 'applied' && outcome.asked, 'filed');
  assert.deepEqual(workbench.updates[0]?.patch['labels'], ['question-pending']);
  assert.deepEqual([questions.filed[0]?.question.kind, questions.filed[0]?.question.proceeds], ['product_direction', ['SQLite']]);
});

test('duplicate: status cancelled with a duplicate cancellation and nothing else', () => {
  assert.deepEqual(triagePatch(task({ acceptance: '' }), DUPLICATE, IDENTITY), {
    status: 'cancelled', cancellation: { resolution: 'duplicate', reason: 'Duplicate of POUR-1 (triage)' },
  });
});

test('model text written to Workbench is redacted', () => {
  const redact = (text: string): string => text.replace('Exports', '[redacted]');
  assert.equal(triagePatch(task(), READY, redact)['acceptance'], `${TRIAGE_ACCEPTANCE_MARKER}\n[redacted] a CSV`);
});

const SECRET = 'sk-question-secret';
const LEAKY_POINT = { question: `Use ${SECRET}?`, option: `Keep ${SECRET}`, reason: `It is ${SECRET}.` };
const LEAKY: TriageDecision = {
  action: 'blocked', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] }, question: LEAKY_POINT.question,
  recommended: { option: LEAKY_POINT.option, reason: LEAKY_POINT.reason }, options: [LEAKY_POINT.option, `Drop ${SECRET}`], proceeds: [LEAKY_POINT.option], provenance: false,
};
const LEAKY_READY: TriageDecision = { action: 'ready', fields: LEAKY.fields, agentDecision: LEAKY_POINT };
const redactSecret = (text: string): string => text.replaceAll(SECRET, '[redacted]');

for (const [name, decision, labelsUnreadable, refusal, claimRefused, places] of [
  ['filed for Kevin', LEAKY, false, undefined, false, ['filed', 'comment']],
  ['refused by Workbench', LEAKY, false, new WorkbenchError(`no: ${SECRET}`, 409), false, ['patch', 'comment']],
  ['on a ticket that cannot be claimed', LEAKY, false, undefined, true, ['patch', 'comment']],
  ['on an outside ticket', { ...LEAKY, provenance: true }, false, undefined, false, ['patch', 'comment']],
  ['Tess cannot decide', { ...LEAKY, toKevin: false }, false, undefined, false, ['patch', 'comment']],
  ['Tess cannot decide, with unreadable labels', { ...LEAKY, toKevin: false }, true, undefined, false, ['comment']],
  ['Tess decided but held back', { ...LEAKY, toKevin: false, heldBack: LEAKY_POINT }, false, undefined, false, ['patch', 'comment']],
  ['Tess decided', LEAKY_READY, false, undefined, false, ['patch']],
] as const) {
  test(`BULLPEN-857: the text of a question ${name} is redacted everywhere it is written`, async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const workbench = fakeWorkbench();
    const questions = fakeQuestions(refusal);
    if (claimRefused) workbench.claim = async () => { throw new TypeError(`fetch failed: ${SECRET}`); };
    await applyDecision(workbench, task(labelsUnreadable ? { labelsUnreadable } : {}), decision, redactSecret, questions);
    const written = { patch: JSON.stringify(workbench.updates), filed: JSON.stringify(questions.filed), comment: JSON.stringify(workbench.comments) };
    assert.equal(JSON.stringify([written, warn.mock.calls.map((call) => call.arguments)]).includes(SECRET), false);
    assert.deepEqual(Object.entries(written).filter(([, text]) => text.includes('Use [redacted]?')).map(([place]) => place), places);
  });
}

test('BULLPEN-857: a cleaned decision carries no secret in its question, options or recommendation', () => {
  const point = { option: 'Keep [redacted]', reason: 'It is [redacted].' };
  assert.deepEqual(cleanDecision(LEAKY, redactSecret), {
    ...LEAKY, question: 'Use [redacted]?', options: [point.option, 'Drop [redacted]'], proceeds: [point.option], recommended: point,
  });
});

test('applyDecision PATCHes under the listed version, then comments exactly once', async () => {
  const workbench = fakeWorkbench();
  const outcome = await applyDecision(workbench, task(), DUPLICATE, IDENTITY);
  assert.deepEqual(outcome, { kind: 'applied', fields: ['status', 'cancellation'], commented: true, version: 5 });
  assert.deepEqual(workbench.updates.map((update) => [update.id, update.version]), [['POUR-5', 4]]);
  assert.equal(workbench.comments.length, 1);
  assert.match(workbench.comments[0]?.body ?? '', /duplicate of POUR-1/);
});

test('applyDecision reports the changed field names for each action', async () => {
  assert.deepEqual(await applyDecision(fakeWorkbench(), task(), READY, IDENTITY), { kind: 'applied', fields: ['status', 'acceptance', 'depends_on'], commented: true, version: 5 });
  assert.deepEqual(await applyDecision(fakeWorkbench(), task(), BLOCKED, IDENTITY, fakeQuestions()), { kind: 'applied', fields: ['status', 'work_type', 'complexity', 'labels'], commented: true, version: 5, asked: 'filed' });
});

test('a version conflict skips the ticket and posts no comment', async () => {
  const workbench = fakeWorkbench({ updateError: new WorkbenchError('version 4 is stale', 409, 'stale_version') });
  assert.deepEqual(await applyDecision(workbench, task(), READY, IDENTITY), { kind: 'conflict' });
  assert.equal(workbench.comments.length, 0);
});

test('another Workbench refusal (a dependency cycle 409) is a failure, not a conflict', async () => {
  const workbench = fakeWorkbench({ updateError: new WorkbenchError('Dependency would create a cycle', 409) });
  assert.deepEqual(await applyDecision(workbench, task(), READY, IDENTITY), { kind: 'failed', status: 409, code: undefined });
  assert.equal(workbench.comments.length, 0);
});

test('a failed comment after a good PATCH still counts as applied, with commented false', async () => {
  const workbench = fakeWorkbench({ commentError: new WorkbenchError('down', 503) });
  assert.deepEqual(await applyDecision(workbench, task(), READY, IDENTITY), { kind: 'applied', fields: ['status', 'acceptance', 'depends_on'], commented: false, version: 5 });
});

test('the comment says what triage did', () => {
  assert.equal(
    triageComment(READY, IDENTITY),
    'Triage (Tess): first pass done, moved to Ready. Also added acceptance criteria (marked as added by triage); added dependencies POUR-1.',
  );
  assert.equal(triageComment({ action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } }, IDENTITY), 'Triage (Tess): first pass done, moved to Ready. No fields changed.');
  assert.match(triageComment(BLOCKED, IDENTITY), /Postgres or SQLite\? Options: Postgres \/ SQLite\. Also set work type research; set complexity 4\.$/);
});

test('the question and options are flattened to one line; acceptance keeps its lines', () => {
  const decision: TriageDecision = {
    action: 'blocked', fields: { acceptance: '- exports "CSV"\n- has a header', workType: undefined, addDependsOn: [] },
    question: 'Use\n"Postgres"?', options: ['Postgres\nnow', 'SQLite'], provenance: true,
  };
  const cleaned = cleanDecision(decision, IDENTITY);
  assert.deepEqual(cleaned.action === 'blocked' ? [cleaned.question, cleaned.options, cleaned.fields.acceptance] : [], [
    "Use 'Postgres'?", ['Postgres now', 'SQLite'], '- exports "CSV"\n- has a header',
  ]);
  const patch = triagePatch(task(), decision, IDENTITY);
  assert.equal(patch['acceptance'], `${TRIAGE_ACCEPTANCE_MARKER}\n- exports "CSV"\n- has a header`);
  assert.equal((patch['blocker'] as { reason: string }).reason, "Use 'Postgres'?");
});

test('acceptance is redacted and capped at 4000 characters', () => {
  const long = `token SECRET\n${'y'.repeat(5000)}`;
  const clean = cleanAcceptance(long, (text) => text.replace('SECRET', '[redacted]'));
  assert.ok(clean.startsWith('token [redacted]\ny'));
  assert.equal(clean.length, 4000);
  assert.ok(clean.endsWith('…'));
});

test('BULLPEN-87: text written below an earlier reading list survives a new triage, after the new list', () => {
  const decision: TriageDecision = { action: 'ready', fields: { ...READY.fields, readingList: { startHere: ['a.ts'], skip: [] } } };
  const description = `Kevin text\n\n${READING_LIST_MARKER}\nStart here:\n- old.ts\nSkip:\n- x\n\nAdded later by Kevin.`;
  const patched = String(triagePatch(task({ description }), decision, IDENTITY)['description']);
  assert.equal(patched, `Kevin text\n\n${READING_LIST_MARKER}\nStart here:\n- a.ts\n\nAdded later by Kevin.`);
});

test('BULLPEN-72: the reading list goes at the end of the description, redacted, and replaces an earlier one', () => {
  const decision: TriageDecision = { action: 'ready', fields: { ...READY.fields, readingList: { startHere: ['src/app.ts', 'key sk-SECRET'], skip: ['dist/'] } } };
  const redact = (text: string): string => text.replace('sk-SECRET', '[redacted]');
  const list = `${READING_LIST_MARKER}\nStart here:\n- src/app.ts\n- key [redacted]\nSkip:\n- dist/`;
  for (const description of ['Kevin text', `Kevin text\n\n${READING_LIST_MARKER}\nStart here:\n- old.ts`]) {
    assert.equal(triagePatch(task({ description }), decision, redact)['description'], `Kevin text\n\n${list}`, description);
  }
  assert.match(triageComment(decision, redact), /added a reading list to the description/);
  assert.equal('description' in triagePatch(task(), READY, IDENTITY), false, 'no list, no description change');
});

test('an open point Tess decides: ready, with the choice and reason written into the spec, and no question to Kevin', () => {
  const decision: TriageDecision = { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] }, agentDecision: { question: 'Use CSV headers?', option: 'Yes', reason: 'Existing exports have them.' } };
  const patch = triagePatch(task({ description: 'Export rows.' }), decision, IDENTITY);
  assert.equal(patch['status'], 'ready');
  assert.equal(patch['blocker'], null);
  assert.match(String(patch['description']), /^Export rows\.\n\n.*decided an open point.*Yes.*Existing exports have them\./s);
});

test('an open point Tess cannot decide leaves the ticket text as it is, so the fingerprint it records is the text it reads', async () => {
  const decision: TriageDecision = { action: 'blocked', fields: { acceptance: 'Exports headers', workType: undefined, addDependsOn: [] }, question: 'Use CSV headers?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false, toKevin: false };
  const workbench = fakeWorkbench();
  await applyDecision(workbench, task(), decision, IDENTITY);
  const patch = workbench.updates[0]?.patch ?? {};
  assert.equal('acceptance' in patch, false);
  assert.equal('description' in patch, false);
});

test('an open point Tess cannot decide on a ticket whose labels are unreadable stays in needs-spec, with no label and no blocker written', async () => {
  const decision: TriageDecision = { action: 'blocked', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] }, question: 'Use CSV headers?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false, toKevin: false };
  const workbench = fakeWorkbench();
  await applyDecision(workbench, task({ labelsUnreadable: true }), decision, IDENTITY);
  const patch = workbench.updates[0]?.patch ?? {};
  assert.equal(patch['status'], 'needs_spec', 'never blocked: a blocker with no label would return to Ready undecided');
  assert.equal('labels' in patch, false, 'unreadable labels are never written back');
  assert.equal('blocker' in patch && patch['blocker'] !== null, false, 'no Kevin or agent blocker is written');
});

test('BULLPEN-457: a ready decision on a ticket whose labels are unreadable never writes them back and never moves it to Ready', async () => {
  const decision: TriageDecision = { action: 'ready', fields: { acceptance: 'Exports a CSV', workType: undefined, addDependsOn: [], complexity: 3 } };
  const cases = [['needs_spec', 'needs_spec', /stays in needs-spec until its text changes or they can be read/], ['blocked', 'needs_spec', /stays in needs-spec/], ['ready', 'ready', /left in Ready/]] as const;
  for (const [from, to, comment] of cases) {
    const workbench = fakeWorkbench();
    const outcome = await applyDecision(workbench, task({ status: from, labelsUnreadable: true, labels: ['triage-undecided', 'human-only'] }), decision, IDENTITY);
    const patch = workbench.updates[0]?.patch ?? {};
    assert.equal(patch['status'], to, from);
    assert.equal('labels' in patch, false, from);
    assert.equal('acceptance' in patch, from === 'ready', `${from}: held text is unchanged, so the hold lasts until someone edits it`);
    assert.match(workbench.comments[0]?.body ?? '', comment, from);
    assert.equal(outcome.kind === 'applied' && outcome.held === true, from !== 'ready', from);
  }
});

test('a decided open point held back on a protected ticket says so in its comment, not that Tess could not choose', async () => {
  const decision: TriageDecision = { action: 'blocked', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] }, question: 'Use CSV?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes'], provenance: false, toKevin: false, heldBack: { question: 'Use CSV?', option: 'Yes', reason: 'Existing exports have headers.' } };
  const workbench = fakeWorkbench();
  await applyDecision(workbench, task(), decision, IDENTITY);
  assert.match(workbench.comments[0]?.body ?? '', /decision is not written in/);
  assert.doesNotMatch(workbench.comments[0]?.body ?? '', /could not choose/);
});

test('an open point Tess cannot decide: blocked on the agent with a weekly check, labelled until the text changes; no question to Kevin', () => {
  const decision: TriageDecision = { action: 'blocked', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] }, question: 'Use CSV headers?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false, toKevin: false };
  const patch = triagePatch(task(), decision, IDENTITY);
  assert.equal(patch['status'], 'blocked');
  assert.deepEqual(patch['labels'], ['triage-undecided']);
  const blocker = patch['blocker'] as { cause: string; check_after: number; resolution: { owner: string; condition: unknown } };
  assert.equal(blocker.resolution.owner, 'agent');
  assert.deepEqual(blocker.resolution.condition, { kind: 'hold_cleared', label: 'triage-undecided' });
  assert.ok(blocker.check_after > Date.now() / 1000);
});

test('BULLPEN-322: an item an agent cannot verify (the BULLPEN-191 case) is noted as follow-up and the acceptance is left whole', async () => {
  const acceptance = '- The pause is skipped when no release is waiting.\n- Count how many 8-15 Dec interruptions matched a release.';
  const item = "Count interruptions from Bullpen's database";
  const cases: [string, object, string | undefined][] = [
    ['one item needs the database', { unverifiable_acceptance: [{ item, needs: 'kevin_data' }] }, `d\n\n${FOLLOW_UP_MARKER}\n- ${item} (needs Kevin's data)`],
    ['every item is verifiable', {}, undefined],
    ['an empty list', { unverifiable_acceptance: [] }, undefined],
  ];
  for (const [name, submitted, description] of cases) {
    const ticket = task({ acceptance, status: 'ready' });
    const validation = validateDecision({ action: 'ready', ...submitted }, { ticket, openTickets: new Map(), cutover: {} });
    assert.ok(validation.ok, name);
    const workbench = fakeWorkbench();
    await applyDecision(workbench, ticket, cleanDecision(validation.decision, IDENTITY), IDENTITY);
    assert.deepEqual(workbench.updates.map((update) => update.patch), description === undefined ? [] : [{ status: 'ready', blocker: null, description }], name);
  }
});

test('BULLPEN-322: a second triage replaces the follow-up section and keeps the reading list and what a person wrote below', () => {
  const followUps = (item: string): TriageDecision => ({ action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [], readingList: { startHere: ['src/'], skip: [] }, followUps: [{ item, needs: 'other_repo' }] } });
  const first = String(triagePatch(task(), followUps('old item'), IDENTITY)['description']);
  const second = String(triagePatch(task({ description: `${first}\n- a person's bullet` }), followUps('new item'), IDENTITY)['description']);
  assert.equal(second, `d\n\n${READING_LIST_MARKER}\nStart here:\n- src/\n\n${FOLLOW_UP_MARKER}\n- new item (needs another repo)\n\n- a person's bullet`);
});
