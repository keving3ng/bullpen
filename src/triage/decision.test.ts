import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import { validateDecision } from './decision.js';
import type { DecisionContext, DecisionValidation, TriageDecision } from './decision.js';

function task(overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id: 'POUR-5', projectId: 'pour', title: 'Add CSV export', description: 'd', acceptance: '', status: 'backlog', version: 4, labels: [],
    priority: 2, createdAt: 100, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

function context(overrides: Partial<WorkbenchTaskDetail> = {}, open: string[] = ['POUR-5', 'POUR-1', 'POUR-2']): DecisionContext {
  return { ticket: task(overrides), openTicketIds: new Set(open) };
}

function decisionOf(validation: DecisionValidation): TriageDecision {
  assert.equal(validation.ok, true, JSON.stringify(validation));
  if (!validation.ok) throw new Error('invalid');
  return validation.decision;
}

test('a ready decision keeps the model acceptance only when the ticket has none', () => {
  const withNone = decisionOf(validateDecision({ action: 'ready', acceptance: '  Exports a CSV  ' }, context()));
  assert.deepEqual(withNone, { action: 'ready', fields: { acceptance: 'Exports a CSV', workType: undefined, addDependsOn: [] } });
  const withSome = decisionOf(validateDecision({ action: 'ready', acceptance: 'Something else' }, context({ acceptance: 'Kevin wrote this' })));
  assert.equal(withSome.action === 'ready' ? withSome.fields.acceptance : 'x', undefined);
  const blank = decisionOf(validateDecision({ action: 'ready', acceptance: '   ' }, context()));
  assert.equal(blank.action === 'ready' ? blank.fields.acceptance : 'x', undefined);
});

test('priority is never applied: Workbench always has one, so a submitted priority is ignored', () => {
  const decision = decisionOf(validateDecision({ action: 'ready', priority: 3 }, context({ priority: 0 })));
  assert.deepEqual(decision, { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } });
  assert.equal(validateDecision({ action: 'ready', priority: 7 }, context()).ok, false, 'out-of-range priority is malformed output');
});

test('work_type is set only when the ticket has no valid one', () => {
  const kept = decisionOf(validateDecision({ action: 'ready', work_type: 'research' }, context({ workType: 'planned' })));
  assert.equal(kept.action === 'ready' ? kept.fields.workType : 'x', undefined);
  const filled = decisionOf(validateDecision({ action: 'ready', work_type: 'research' }, context({ workType: '' })));
  assert.equal(filled.action === 'ready' ? filled.fields.workType : 'x', 'research');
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

test('a duplicate of a ticket cancelled earlier in the run (no longer open) is refused', () => {
  const validation = validateDecision({ action: 'duplicate', duplicate_of: 'POUR-2' }, context({}, ['POUR-5', 'POUR-1']));
  assert.deepEqual(validation, { ok: false, reason: 'duplicate_target' });
});

test('blocked requires a question and 2-4 options', () => {
  const ok = decisionOf(validateDecision({ action: 'blocked', question: ' Postgres or SQLite? ', options: ['Postgres', 'SQLite'] }, context()));
  assert.equal(ok.action, 'blocked');
  assert.equal(ok.action === 'blocked' ? ok.question : '', 'Postgres or SQLite?');
  assert.deepEqual(validateDecision({ action: 'blocked', options: ['a', 'b'] }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: '   ', options: ['a', 'b'] }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?' }, context()), { ok: false, reason: 'missing_question' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?', options: ['a'] }, context()), { ok: false, reason: 'schema' });
  assert.deepEqual(validateDecision({ action: 'blocked', question: 'Which?', options: ['a', 'b', 'c', 'd', 'e'] }, context()), { ok: false, reason: 'schema' });
});

test('malformed model output is invalid, never thrown', () => {
  for (const raw of [undefined, null, 'ready', 42, [], {}, { action: 'done' }, { action: 'ready', acceptance: 'x'.repeat(4001) }, { action: 'ready', depends_on: 'POUR-1' }]) {
    assert.deepEqual(validateDecision(raw, context()), { ok: false, reason: 'schema' }, JSON.stringify(raw) ?? 'undefined');
  }
});

test('model_selection is accepted and not acted on', () => {
  const decision = decisionOf(validateDecision({ action: 'ready', model_selection: 'haiku implements, opus reviews' }, context()));
  assert.deepEqual(decision, { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } });
});
