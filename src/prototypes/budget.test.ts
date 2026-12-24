import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { recordPrototypeChange } from '../store/prototypes.js';
import { automaticRuns, PROTOTYPE_BUDGET_REASON, PROTOTYPE_BUSY_REASON, refusePrototypeStart } from './budget.js';

const project = (name: string, prototype?: string): ProjectConfig =>
  ({ name, kind: 'code', workbenchProject: name, repo: 'r', testCommand: ['npm', 'test'], deploy: { kind: 'none' }, ...(prototype === undefined ? {} : { prototype }) });
const GUT = project('proto-gut', 'gut');
const OTHER = project('proto-other', 'other');
const REAL = project('overpour');

test('automatic prototype runs stop at 6, then at 4 per round after Kevin\'s change, which always starts', () => {
  const db = openDatabase(':memory:');
  let next = 0;
  const run = (ticket: string, at: string, outcome = 'done', startedBy: string | null = 'auto') =>
    db.prepare('INSERT INTO runs (id, project, ticket, directive, status, started_at, outcome, started_by) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
      .run(`run-${next++}`, GUT.name, ticket, 'ended', at, outcome, startedBy);
  const refusal = (ticket: string, active: string[] = []) => refusePrototypeStart(db, GUT, ticket, active, [GUT, OTHER, REAL]);

  for (let i = 0; i < 5; i++) run('GUT-1', '2026-12-08T01:00:00.000Z');
  run('GUT-1', '2026-12-08T01:00:00.000Z', 'claim_failed');
  run('GUT-1', '2026-12-08T01:00:00.000Z', 'done', 'tap'); // BULLPEN-84: a run Kevin started himself spends no budget
  assert.equal(refusal('GUT-2'), undefined);
  run('GUT-2', '2026-12-08T01:00:00.000Z', 'done', null); // rows from before started_by count as automatic
  assert.equal(refusal('GUT-3'), PROTOTYPE_BUDGET_REASON);

  recordPrototypeChange(db, 'GUT-4', 'gut', new Date('2026-12-08T02:00:00.000Z'));
  for (let i = 0; i < 4; i++) run('GUT-5', '2026-12-08T03:00:00.000Z');
  assert.equal(refusal('GUT-5'), PROTOTYPE_BUDGET_REASON);
  assert.equal(refusal('GUT-4'), undefined, 'a change Kevin asked for starts with the budget spent');
  assert.equal(refusal('GUT-4', [OTHER.name]), PROTOTYPE_BUSY_REASON);
  assert.equal(refusal('GUT-4', [REAL.name]), undefined);
  assert.equal(refusePrototypeStart(db, REAL, 'POUR-1', [GUT.name], [GUT, REAL]), undefined);
});

test('BULLPEN-430: a run that /ship now stopped spends none of a prototype\'s automatic runs', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, outcome, started_by) VALUES ('run-1', ?, 'GUT-1', 0, 'released', '2026-12-08T01:00:00.000Z', 'stopped_for_release', 'auto')").run(GUT.name);
  assert.equal(automaticRuns(db, GUT.name, 'gut').used, 0);
});
