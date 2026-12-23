import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import {
  seedDirectiveZero, createDirective, listDirectives, linkTicket, checkDispatch, previewDispatch, getTicketDirective,
  getDirective, getDirectiveSource, proposeStandingDirective, recordDirectDirective, setDirectiveUrgent,
} from './directives.js';
import type { GuardResult } from './directives.js';

const PROJECTS = ['overpour', 'vivisualizer'];
const REDACTOR = new Redactor();
const SECRET = 'directive-secret-value-123';
REDACTOR.register(SECRET);

function freshDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  return db;
}

function insertRun(db: ReturnType<typeof openDatabase>, project: string, status: string, suffix = '', ticket = 't'): void {
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, ?, ?, 0, ?, '2026-01-01T00:00:00Z')",
  ).run(`run-${project}-${status}${suffix}`, project, ticket, status);
}

test('seedDirectiveZero is idempotent', () => {
  const db = freshDb();
  seedDirectiveZero(db);
  const all = listDirectives(db, false);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0], {
    id: 0, kind: 'standing', text: 'Work the Ready queue', createdAt: all[0]?.createdAt ?? '', active: true, urgent: false,
  });
});

test('createDirective assigns ids above zero and listDirectives filters active', () => {
  const db = freshDb();
  const created = createDirective(db, REDACTOR, 'direct', 'Ship it');
  assert.ok(created.id > 0);
  db.prepare('UPDATE directives SET active = 0 WHERE id = ?').run(created.id);
  assert.equal(listDirectives(db, true).length, 1);
  assert.equal(listDirectives(db, false).length, 2);
});

test('dispatch without directive → no_directive', () => {
  const db = freshDb();
  const base = { project: 'overpour', ticket: 'T1', knownProjects: PROJECTS };
  assert.deepEqual(checkDispatch(db, { ...base, directiveId: undefined }), { ok: false, reason: 'no_directive' });
  assert.deepEqual(checkDispatch(db, { ...base, directiveId: 999 }), { ok: false, reason: 'no_directive' });
});

test('previewDispatch gives the same verdicts as checkDispatch but never links the ticket', () => {
  const db = freshDb();
  const d = createDirective(db, REDACTOR, 'direct', 'x');
  const input = { project: 'overpour', ticket: 'T1', directiveId: d.id, knownProjects: PROJECTS };
  assert.deepEqual(previewDispatch(db, input), { ok: true, directiveId: d.id });
  assert.equal(getTicketDirective(db, 'T1'), undefined);
  assert.deepEqual(previewDispatch(db, { ...input, project: 'nope' }), { ok: false, reason: 'unknown_project' });
  assert.deepEqual(checkDispatch(db, { ...input, project: 'nope' }), { ok: false, reason: 'unknown_project' });
  assert.deepEqual(previewDispatch(db, { ...input, directiveId: 999 }), { ok: false, reason: 'no_directive' });
  db.prepare('UPDATE directives SET active = 0 WHERE id = ?').run(d.id);
  assert.deepEqual(previewDispatch(db, input), { ok: false, reason: 'inactive_directive' });
  assert.deepEqual(checkDispatch(db, input), { ok: false, reason: 'inactive_directive' });
  assert.equal(getTicketDirective(db, 'T1'), undefined);
});

test('overall ceiling: runs held in other repos count against the ceiling, so a fourth run in any repo is refused', () => {
  const projects = [...PROJECTS, 'bullpen'];
  const cases: { name: string; held: [string, string][]; expected: GuardResult }[] = [
    { name: 'overpour x2 + vivisualizer x1 running: bullpen refused', held: [['overpour', 'running'], ['overpour', 'running'], ['vivisualizer', 'running']], expected: { ok: false, reason: 'repo_busy' } },
    { name: 'awaiting_deploy runs in other repos count too', held: [['overpour', 'awaiting_deploy'], ['vivisualizer', 'awaiting_deploy'], ['vivisualizer', 'running']], expected: { ok: false, reason: 'repo_busy' } },
    { name: 'two runs in other repos: bullpen still starts', held: [['overpour', 'running'], ['vivisualizer', 'awaiting_deploy']], expected: { ok: true, directiveId: 0 } },
    { name: 'finished runs do not count', held: [['overpour', 'running'], ['overpour', 'done'], ['vivisualizer', 'running']], expected: { ok: true, directiveId: 0 } },
  ];
  for (const { name, held, expected } of cases) {
    const db = freshDb();
    held.forEach(([project, status], index) => insertRun(db, project, status, `-${index}`, `H-${index}`));
    const input = { project: 'bullpen', ticket: 'NEW-1', directiveId: 0, knownProjects: projects, runCeiling: 3 };
    assert.deepEqual(previewDispatch(db, input), expected, name);
    assert.deepEqual(checkDispatch(db, input), expected, name);
  }
});

test('FIX1-NOCAP: the dispatch guard lets any repo, bullpen included, hold runs up to the overall ceiling', () => {
  const ceiling = 5;
  for (const project of ['overpour', 'bullpen']) {
    const db = freshDb();
    const input = { project, ticket: 'T3', directiveId: 0, knownProjects: [...PROJECTS, 'bullpen'], runCeiling: ceiling };
    for (let held = 1; held < ceiling; held += 1) insertRun(db, project, 'running', `-${held}`);
    assert.deepEqual(checkDispatch(db, input), { ok: true, directiveId: 0 }, `${project}: below the ceiling`);
    insertRun(db, project, 'running', `-${ceiling}`);
    assert.deepEqual(checkDispatch(db, { ...input, ticket: 'T4' }), { ok: false, reason: 'repo_busy' }, `${project}: at the ceiling`);
  }
});

test('a held ticket is refused whatever the case of its id, so a lower-case duplicate cannot start', () => {
  const projects = [...PROJECTS, 'bullpen'];
  const db = freshDb();
  insertRun(db, 'bullpen', 'running', '', 'BULLPEN-1');
  const input = { project: 'bullpen', directiveId: 0, knownProjects: projects, runCeiling: 3 };
  assert.deepEqual(previewDispatch(db, { ...input, ticket: 'bullpen-1' }), { ok: false, reason: 'ticket_running' });
});

test('a P0 start in a fourth repo is still refused while three runs hold the overall ceiling in other repos', () => {
  const projects = [...PROJECTS, 'kwant', 'bullpen'];
  const db = freshDb();
  insertRun(db, 'overpour', 'running', 'a', 'A-1');
  insertRun(db, 'vivisualizer', 'awaiting_deploy', 'b', 'B-1');
  insertRun(db, 'kwant', 'running', 'c', 'C-1');
  const input = { project: 'bullpen', directiveId: 0, knownProjects: projects, runCeiling: 3, ticket: 'P0-1' };
  assert.deepEqual(previewDispatch(db, input), { ok: false, reason: 'repo_busy' });
  assert.deepEqual(checkDispatch(db, input), { ok: false, reason: 'repo_busy' });
});

test('a ticket that already holds a run is refused in every repo, bullpen included, while another ticket in the same repo still starts', () => {
  const projects = [...PROJECTS, 'bullpen'];
  for (const project of projects) {
    for (const status of ['running', 'awaiting_deploy']) {
      const db = freshDb();
      insertRun(db, project, status, '', 'X-1');
      const input = { project, directiveId: 0, knownProjects: projects, runCeiling: 3 };
      assert.deepEqual(previewDispatch(db, { ...input, ticket: 'X-1' }), { ok: false, reason: 'ticket_running' }, `${project} ${status}`);
      assert.deepEqual(checkDispatch(db, { ...input, ticket: 'X-1' }), { ok: false, reason: 'ticket_running' }, `${project} ${status}`);
      assert.deepEqual(previewDispatch(db, { ...input, ticket: 'Y-2' }), { ok: true, directiveId: 0 }, `${project} ${status}`);
    }
  }
});

test('BULLPEN-394: a second start of a held ticket is refused whatever the case of its id', () => {
  const db = freshDb();
  insertRun(db, 'overpour', 'running', '', 'POUR-7');
  const input = { project: 'overpour', directiveId: 0, knownProjects: PROJECTS, runCeiling: 3 };
  for (const ticket of ['pour-7', 'Pour-7']) {
    assert.deepEqual(previewDispatch(db, { ...input, ticket }), { ok: false, reason: 'ticket_running' }, ticket);
  }
});

test('ok links ticket_directive', () => {
  const db = freshDb();
  insertRun(db, 'overpour', 'done');
  const result = checkDispatch(db, { project: 'overpour', ticket: 'T1', directiveId: 0, knownProjects: PROJECTS });
  assert.deepEqual(result, { ok: true, directiveId: 0 });
  const row = db.prepare('SELECT directive FROM ticket_directive WHERE ticket = ?').get('T1');
  assert.equal(row?.['directive'], 0);
  linkTicket(db, 'T1', 5);
  assert.equal(db.prepare('SELECT directive FROM ticket_directive WHERE ticket = ?').get('T1')?.['directive'], 5);
});

test('a dispatch under #0 never downgrades an existing non-zero link', () => {
  const db = freshDb();
  linkTicket(db, 'T1', 5);
  assert.deepEqual(checkDispatch(db, { project: 'overpour', ticket: 'T1', directiveId: 0, knownProjects: PROJECTS }), { ok: true, directiveId: 0 });
  assert.equal(getTicketDirective(db, 'T1'), 5);
  linkTicket(db, 'T1', 0);
  assert.equal(getTicketDirective(db, 'T1'), 5);
});

test('recordDirectDirective stores an active direct directive with its source message', () => {
  const db = freshDb();
  const directive = recordDirectDirective(db, REDACTOR, 'Add CSV export', { messageId: 4242, text: 'please add csv export' });
  assert.equal(directive.kind, 'direct');
  assert.equal(directive.active, true);
  assert.deepEqual(getDirectiveSource(db, directive.id), { messageId: 4242, text: 'please add csv export' });
});

test('proposeStandingDirective stores an inactive standing directive with no source', () => {
  const db = freshDb();
  const directive = proposeStandingDirective(db, REDACTOR, 'Keep deps patched');
  assert.equal(directive.kind, 'standing');
  assert.equal(directive.active, false);
  assert.equal(getDirectiveSource(db, directive.id), undefined);
});

test('dispatch under a proposed (not yet approved) standing directive is refused', () => {
  const db = freshDb();
  const proposed = proposeStandingDirective(db, REDACTOR, 'Deploy every hour');
  const result = checkDispatch(db, { project: 'overpour', ticket: 'T1', directiveId: proposed.id, knownProjects: PROJECTS });
  assert.deepEqual(result, { ok: false, reason: 'inactive_directive' });
  assert.equal(getTicketDirective(db, 'T1'), undefined);
});

test('directive text and source text are redacted at insert', () => {
  const db = freshDb();
  const direct = recordDirectDirective(db, REDACTOR, `deploy with ${SECRET}`, { messageId: 1, text: `token ${SECRET}` });
  const standing = proposeStandingDirective(db, REDACTOR, `rotate ${SECRET} weekly`);
  const plain = createDirective(db, REDACTOR, 'direct', `use ${SECRET}`);
  for (const directive of [direct, standing, plain]) {
    assert.ok(!(getDirective(db, directive.id)?.text ?? '').includes(SECRET), directive.text);
  }
  assert.ok(!(getDirectiveSource(db, direct.id)?.text ?? '').includes(SECRET));
});

test('setDirectiveUrgent sets and clears the urgent flag; new directives are not urgent', () => {
  const db = freshDb();
  const d = createDirective(db, REDACTOR, 'direct', 'Fix prod');
  assert.equal(d.urgent, false);
  setDirectiveUrgent(db, d.id, true);
  assert.equal(getDirective(db, d.id)?.urgent, true);
  assert.equal(listDirectives(db, true).find((directive) => directive.id === d.id)?.urgent, true);
  setDirectiveUrgent(db, d.id, false);
  assert.equal(getDirective(db, d.id)?.urgent, false);
});
