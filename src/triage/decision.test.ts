import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import { validateDecision } from './decision.js';
import type { DecisionContext, DecisionValidation, TriageDecision } from './decision.js';

function task(overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id: 'POUR-5', projectId: 'pour', title: 'Add CSV export', description: 'd', acceptance: '', status: 'needs_spec', version: 4, labels: [],
    priority: 2, createdAt: 100, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

function context(overrides: Partial<WorkbenchTaskDetail> = {}, open: string[] = ['POUR-5', 'POUR-1', 'POUR-2'], others: WorkbenchTaskDetail[] = []): DecisionContext {
  const ticket = task(overrides);
  const openTickets = new Map<string, WorkbenchTaskDetail>(open.map((id) => [id, task({ id, createdAt: 10 })]));
  openTickets.set(ticket.id, ticket);
  for (const other of others) openTickets.set(other.id, other);
  return { ticket, openTickets, cutover: {} };
}

function decisionOf(validation: DecisionValidation): TriageDecision {
  assert.equal(validation.ok, true, JSON.stringify(validation));
  if (!validation.ok) throw new Error('invalid');
  return validation.decision;
}

test('a ready decision keeps the model acceptance and complexity only when the ticket has none', () => {
  const withNone = decisionOf(validateDecision({ action: 'ready', acceptance: '  Exports a CSV  ' }, context()));
  assert.deepEqual(withNone, { action: 'ready', fields: { acceptance: 'Exports a CSV', workType: undefined, addDependsOn: [] } });
  const withSome = decisionOf(validateDecision({ action: 'ready', acceptance: 'Something else' }, context({ acceptance: 'Kevin wrote this' })));
  assert.equal(withSome.action === 'ready' ? withSome.fields.acceptance : 'x', undefined);
  const blank = decisionOf(validateDecision({ action: 'ready', acceptance: '   ' }, context()));
  assert.equal(blank.action === 'ready' ? blank.fields.acceptance : 'x', undefined);
  for (const [current, expected] of [[undefined, 6], [3, undefined]] as const) assert.deepEqual(decisionOf(validateDecision({ action: 'ready', complexity: 6 }, context(current === undefined ? {} : { complexity: current }))), { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [], ...(expected === undefined ? {} : { complexity: expected }) } }, `BULLPEN-233: ticket complexity ${String(current)}`);
});

test('BULLPEN-72: a reading list is kept only for a trial project, trimmed and deduped, and dropped when empty', () => {
  const raw = { action: 'ready', start_here: [' src/a.ts ', 'src/a.ts', ''], skip: [] };
  const fieldsFor = (decision: TriageDecision): unknown => (decision.action === 'ready' ? decision.fields.readingList : 'x');
  const cases: Array<[unknown, boolean, unknown]> = [
    [raw, true, { startHere: ['src/a.ts'], skip: [] }],
    [raw, false, undefined],
    [{ action: 'ready', start_here: ['  '] }, true, undefined],
  ];
  for (const [submitted, trial, expected] of cases) {
    const decision = decisionOf(validateDecision(submitted, { ...context(), readingList: trial }));
    assert.deepEqual(fieldsFor(decision), expected, JSON.stringify({ submitted, trial }));
  }
});

test('priority and model_selection are never applied: Workbench always has a priority, so a submitted one is ignored', () => {
  const decision = decisionOf(validateDecision({ action: 'ready', priority: 3, model_selection: 'haiku implements, opus reviews' }, context({ priority: 0 })));
  assert.deepEqual(decision, { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } });
  assert.equal(validateDecision({ action: 'ready', priority: 7 }, context()).ok, false, 'out-of-range priority is malformed output');
});

test('depends_on keeps only other open tickets of the project, upper-cased, deduped, minus existing ones', () => {
  const raw = { action: 'ready', depends_on: ['pour-1', 'POUR-1', 'POUR-404', 'POUR-5', 'VIVI-1', 'POUR-2'] };
  const decision = decisionOf(validateDecision(raw, context({ dependsOn: ['POUR-2'] })));
  assert.deepEqual(decision.action === 'ready' ? decision.fields.addDependsOn : [], ['POUR-1']);
});

test('duplicate_of must name another open ticket of the same project', () => {
  assert.deepEqual(decisionOf(validateDecision({ action: 'duplicate', duplicate_of: 'pour-1' }, context())), { action: 'duplicate', duplicateOf: 'POUR-1' });
  for (const target of [undefined, 'POUR-5', 'POUR-404', 'VIVI-1', 'POUR-9']) {
    const validation = validateDecision({ action: 'duplicate', duplicate_of: target }, context());
    assert.deepEqual(validation, { ok: false, reason: 'duplicate_target' }, String(target));
  }
});

test('a question for Kevin with no usable recommendation is refused, never turned into an agent decision (BULLPEN-430)', () => {
  const base = { action: 'blocked', question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'], to_kevin: true };
  assert.deepEqual(validateDecision(base, context()), { ok: false, reason: 'missing_recommendation' });
  assert.deepEqual(validateDecision({ ...base, recommended: 0, recommended_reason: 'two\nlines' }, context()), { ok: false, reason: 'missing_recommendation' });
});

test('blocked requires a question and 2-4 options', () => {
  const ok = decisionOf(validateDecision({ action: 'blocked', question: ' Postgres or SQLite? ', recommended: 0, recommended_reason: 'Reason.', options: ['Postgres', 'SQLite'] }, context()));
  assert.equal(ok.action, 'blocked');
  assert.equal(ok.action === 'blocked' ? ok.provenance : true, false);
  assert.equal(ok.action === 'blocked' ? ok.question : '', 'Postgres or SQLite?');
  assert.deepEqual(validateDecision({ action: 'blocked', options: ['a', 'b'] }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: '   ', options: ['a', 'b'] }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?' }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?', options: ['a'] }, context()), { ok: false, reason: 'schema' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?', options: ['a', 'b', 'c', 'd', 'e'] }, context()), { ok: false, reason: 'schema' });
});

test('BULLPEN-255: an idea blocked without a usable question goes ready as a proposal, unless the answer changes what gets built', () => {
  const idea = { title: 'Idea: a weekly digest' };
  for (const raw of [{ action: 'blocked' }, { action: 'blocked', question: 'Which?' }, { action: 'blocked', options: ['a', 'b'] }, { action: 'blocked', question: '  ', options: ['a', 'b'] }]) {
    const decision = decisionOf(validateDecision(raw, context(idea)));
    assert.deepEqual([decision.action, decision.action === 'ready' ? decision.fields.workType : undefined], ['ready', 'proposal'], JSON.stringify(raw));
    assert.deepEqual(validateDecision({ ...raw, changes_what_gets_built: true }, context(idea)), { ok: false, reason: 'missing_question' }, JSON.stringify(raw));
  }
});

test('malformed model output is invalid, never thrown', () => {
  for (const raw of [undefined, null, 'ready', 42, [], {}, { action: 'done' }, { action: 'ready', acceptance: 'x'.repeat(4001) }, { action: 'ready', depends_on: 'POUR-1' }]) {
    assert.deepEqual(validateDecision(raw, context()), { ok: false, reason: 'schema' }, JSON.stringify(raw) ?? 'undefined');
  }
});

test('duplicate_of must be open (not cancelled earlier in the run) and older than the ticket being cancelled', () => {
  assert.deepEqual(validateDecision({ action: 'duplicate', duplicate_of: 'POUR-2' }, context({}, ['POUR-5', 'POUR-1'])), { ok: false, reason: 'duplicate_target' });
  const newer = task({ id: 'POUR-1', createdAt: 500 });
  assert.deepEqual(validateDecision({ action: 'duplicate', duplicate_of: 'POUR-1' }, context({ createdAt: 100 }, [], [newer])), { ok: false, reason: 'duplicate_target' });
  const sameAge = task({ id: 'POUR-1', createdAt: 100 });
  assert.deepEqual(validateDecision({ action: 'duplicate', duplicate_of: 'POUR-1' }, context({ createdAt: 100 }, [], [sameAge])), { ok: false, reason: 'duplicate_target' });
});

test('a ticket with external provenance can be neither a duplicate target nor a dependency', () => {
  const external = task({ id: 'POUR-1', createdAt: 10, externalSource: true });
  const unknownCreator = task({ id: 'POUR-2', createdAt: 10, createdBy: 'github-sync' });
  const trusted = task({ id: 'POUR-3', createdAt: 10 });
  const ctx = context({}, [], [external, unknownCreator, trusted]);
  assert.deepEqual(validateDecision({ action: 'duplicate', duplicate_of: 'POUR-1' }, ctx), { ok: false, reason: 'duplicate_target' });
  assert.deepEqual(validateDecision({ action: 'duplicate', duplicate_of: 'POUR-2' }, ctx), { ok: false, reason: 'duplicate_target' });
  const decision = decisionOf(validateDecision({ action: 'ready', depends_on: ['POUR-1', 'POUR-2', 'POUR-3'] }, ctx));
  assert.deepEqual(decision.action === 'ready' ? decision.fields.addDependsOn : [], ['POUR-3']);
});

test('work_type is set only when missing or the default; BULLPEN-230: an idea goes ready as a proposal unless its question changes what gets built', () => {
  const asked = { action: 'blocked', question: 'Cover phones too?', recommended: 0, recommended_reason: 'Reason.', options: ['Yes', 'No'] };
  const cases: Array<[Partial<WorkbenchTaskDetail>, Record<string, unknown>, string, string | undefined]> = [
    [{ title: 'Idea: a weekly digest of shipped work' }, asked, 'ready', 'proposal'],
    [{ labels: ['Idea'] }, asked, 'ready', 'proposal'],
    [{ workType: 'proposal' }, { ...asked, changes_what_gets_built: false }, 'ready', undefined],
    [{}, { ...asked, work_type: 'proposal' }, 'blocked', undefined], [{ workType: '' }, { ...asked, work_type: 'proposal' }, 'blocked', 'proposal'],
    [{ title: 'Idea: try sqlite-vec', workType: 'research' }, { action: 'ready' }, 'ready', undefined],
    [{ workType: 'planned' }, { action: 'ready', work_type: 'research' }, 'ready', 'research'],
    [{ workType: 'planned' }, { action: 'ready', work_type: 'experimental' }, 'ready', 'experimental'],
    [{ workType: 'planned' }, { action: 'ready', work_type: 'proposal' }, 'ready', undefined],
    [{ workType: 'experimental' }, { action: 'ready', work_type: 'research' }, 'ready', undefined],
    [{ workType: 'planned', externalSource: true }, { action: 'ready', work_type: 'research' }, 'ready', undefined],
    [{ workType: 'planned', createdBy: 'some-bot' }, { action: 'ready', work_type: 'experimental' }, 'ready', undefined],
    [{ workType: '' }, { action: 'ready', work_type: 'research' }, 'ready', 'research'],
    [{ title: 'Idea: a weekly digest' }, { ...asked, changes_what_gets_built: true }, 'blocked', 'proposal'],
    [{}, asked, 'blocked', undefined],
  ];
  for (const [ticket, raw, action, workType] of cases) {
    const decision = decisionOf(validateDecision(raw, context(ticket)));
    assert.deepEqual([decision.action, decision.action === 'duplicate' ? 'x' : decision.fields.workType], [action, workType], JSON.stringify({ ticket, raw }));
  }
});

test('BULLPEN-452: blank options never shift which option was chosen or recommended', () => {
  const options = ['  ', 'Postgres', 'SQLite'];
  const asked = validateDecision({ action: 'blocked', question: 'Which?', options, to_kevin: true, recommended: 2, recommended_reason: 'Reason.' }, context());
  assert.ok(asked.ok && asked.decision.action === 'blocked');
  assert.equal(asked.decision.recommended?.option, 'SQLite');
  const chosen = validateDecision({ action: 'blocked', question: 'Which?', options, to_kevin: false, choice: 2, choice_reason: 'Reason.' }, context());
  assert.ok(chosen.ok && chosen.decision.action === 'ready');
  assert.equal(chosen.decision.agentDecision?.option, 'SQLite');
});
