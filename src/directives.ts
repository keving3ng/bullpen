import type { DatabaseSync } from 'node:sqlite';

export interface Directive {
  id: number;
  kind: 'direct' | 'standing';
  text: string;
  createdAt: string;
  active: boolean;
}

export type GuardResult =
  | { ok: true; directiveId: number }
  | { ok: false; reason: 'no_directive' | 'inactive_directive' | 'unknown_project' | 'repo_busy' };

export interface DispatchInput {
  project: string;
  ticket: string;
  directiveId: number | undefined;
  knownProjects: string[];
}

const DIRECTIVE_ZERO_ID = 0;
const DIRECTIVE_ZERO_TEXT = 'Work the Ready queue';
const RUNNING_STATUS = 'running';

interface DirectiveRow {
  id: number;
  kind: 'direct' | 'standing';
  text: string;
  created_at: string;
  active: number;
}

function toDirective(row: DirectiveRow): Directive {
  return { id: row.id, kind: row.kind, text: row.text, createdAt: row.created_at, active: row.active === 1 };
}

export function directiveLabel(id: number): string {
  return `directive:${id}`;
}

export function seedDirectiveZero(db: DatabaseSync): void {
  db.prepare(
    "INSERT OR IGNORE INTO directives (id, kind, text, created_at, active) VALUES (?, 'standing', ?, ?, 1)",
  ).run(DIRECTIVE_ZERO_ID, DIRECTIVE_ZERO_TEXT, new Date().toISOString());
}

export function getDirective(db: DatabaseSync, id: number): Directive | undefined {
  const row = db.prepare('SELECT id, kind, text, created_at, active FROM directives WHERE id = ?').get(id);
  return row === undefined ? undefined : toDirective(row as unknown as DirectiveRow);
}

export function createDirective(db: DatabaseSync, kind: 'direct' | 'standing', text: string): Directive {
  // Ids start above zero: id 0 is reserved for the seeded standing directive.
  const nextId = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM directives').get();
  const id = Number(nextId?.['next'] ?? 1);
  db.prepare('INSERT INTO directives (id, kind, text, created_at, active) VALUES (?, ?, ?, ?, 1)')
    .run(id, kind, text, new Date().toISOString());
  const created = getDirective(db, id);
  if (created === undefined) {
    throw new Error(`Directive ${id} missing after insert`);
  }
  return created;
}

export function listDirectives(db: DatabaseSync, activeOnly: boolean): Directive[] {
  const where = activeOnly ? 'WHERE active = 1' : '';
  const rows = db.prepare(`SELECT id, kind, text, created_at, active FROM directives ${where} ORDER BY id`).all();
  return (rows as unknown as DirectiveRow[]).map(toDirective);
}

/** Links a ticket to a directive. A non-zero link is never downgraded to #0: the stronger link is kept. */
export function linkTicket(db: DatabaseSync, ticket: string, directiveId: number): void {
  db.prepare(
    `INSERT INTO ticket_directive (ticket, directive) VALUES (?, ?)
     ON CONFLICT(ticket) DO UPDATE SET directive = excluded.directive WHERE excluded.directive <> ${DIRECTIVE_ZERO_ID}`,
  ).run(ticket, directiveId);
}

/** The directive a ticket was linked to (by create_ticket or a previous dispatch), if any. */
export function getTicketDirective(db: DatabaseSync, ticket: string): number | undefined {
  const row = db.prepare('SELECT directive FROM ticket_directive WHERE ticket = ?').get(ticket);
  return row === undefined ? undefined : Number(row['directive']);
}

function isRepoBusy(db: DatabaseSync, project: string): boolean {
  const row = db.prepare('SELECT 1 AS busy FROM runs WHERE project = ? AND status = ? LIMIT 1').get(project, RUNNING_STATUS);
  return row !== undefined;
}

export function checkDispatch(db: DatabaseSync, input: DispatchInput): GuardResult {
  if (!input.knownProjects.includes(input.project)) {
    return { ok: false, reason: 'unknown_project' };
  }
  if (input.directiveId === undefined) {
    return { ok: false, reason: 'no_directive' };
  }
  const directive = getDirective(db, input.directiveId);
  if (directive === undefined) {
    return { ok: false, reason: 'no_directive' };
  }
  if (!directive.active) {
    return { ok: false, reason: 'inactive_directive' };
  }
  if (isRepoBusy(db, input.project)) {
    return { ok: false, reason: 'repo_busy' };
  }
  linkTicket(db, input.ticket, directive.id);
  return { ok: true, directiveId: directive.id };
}
