import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './store/db.js';
import {
  seedDirectiveZero, createDirective, listDirectives, linkTicket, checkDispatch, directiveLabel, getTicketDirective,
} from './directives.js';

const PROJECTS = ['overpour', 'vivisualizer'];

function freshDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  return db;
}

function insertRun(db: ReturnType<typeof openDatabase>, project: string, status: string): void {
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, ?, 't', 0, ?, '2026-01-01T00:00:00Z')",
  ).run(`run-${project}-${status}`, project, status);
}

test('seedDirectiveZero is idempotent', () => {
  const db = freshDb();
  seedDirectiveZero(db);
  const all = listDirectives(db, false);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0], {
    id: 0, kind: 'standing', text: 'Work the Ready queue', createdAt: all[0]?.createdAt ?? '', active: true,
  });
});

test('createDirective assigns ids above zero and listDirectives filters active', () => {
  const db = freshDb();
  const created = createDirective(db, 'direct', 'Ship it');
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

test('inactive directive refused', () => {
  const db = freshDb();
  const d = createDirective(db, 'direct', 'x');
  db.prepare('UPDATE directives SET active = 0 WHERE id = ?').run(d.id);
  const result = checkDispatch(db, { project: 'overpour', ticket: 'T1', directiveId: d.id, knownProjects: PROJECTS });
  assert.deepEqual(result, { ok: false, reason: 'inactive_directive' });
});

test('unknown project refused', () => {
  const db = freshDb();
  const result = checkDispatch(db, { project: 'nope', ticket: 'T1', directiveId: 0, knownProjects: PROJECTS });
  assert.deepEqual(result, { ok: false, reason: 'unknown_project' });
});

test('second dispatch while a run is running → repo_busy', () => {
  const db = freshDb();
  insertRun(db, 'overpour', 'running');
  const input = { ticket: 'T2', directiveId: 0, knownProjects: PROJECTS };
  assert.deepEqual(checkDispatch(db, { ...input, project: 'overpour' }), { ok: false, reason: 'repo_busy' });
  assert.deepEqual(checkDispatch(db, { ...input, project: 'vivisualizer' }), { ok: true, directiveId: 0 });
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

test('directiveLabel', () => {
  assert.equal(directiveLabel(7), 'directive:7');
});

test('getTicketDirective returns the linked directive or undefined', () => {
  const db = freshDb();
  assert.equal(getTicketDirective(db, 'T-1'), undefined);
  linkTicket(db, 'T-1', 0);
  assert.equal(getTicketDirective(db, 'T-1'), 0);
});

test('a dispatch under #0 never downgrades an existing non-zero link', () => {
  const db = freshDb();
  linkTicket(db, 'T1', 5);
  assert.deepEqual(checkDispatch(db, { project: 'overpour', ticket: 'T1', directiveId: 0, knownProjects: PROJECTS }), { ok: true, directiveId: 0 });
  assert.equal(getTicketDirective(db, 'T1'), 5);
  linkTicket(db, 'T1', 0);
  assert.equal(getTicketDirective(db, 'T1'), 5);
});
