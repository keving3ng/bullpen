import type { DatabaseSync } from 'node:sqlite';
import { refuseHeldTicket } from './holds.js';
import type { HeldRefusal } from './holds.js';
import type { Redactor } from './store/redact.js';
import type { PacerDenial } from './usage/pacer.js';
import { repoRunLimit } from './repo-limit.js';

export interface Directive {
  id: number;
  kind: 'direct' | 'standing';
  text: string;
  createdAt: string;
  active: boolean;
  /** Set only by Kevin's `/urgent <id>`: the directive may run on the overflow API key while usage is paused. */
  urgent: boolean;
}

/** Keg refused to mint for Bullpen itself over the ticket's provenance (400 required, 409 unavailable, 403 mismatch). */
export type KegProvenanceRefusal = 'keg_provenance_required' | 'keg_provenance_unavailable' | 'keg_provenance_mismatch';

/**
 * The supervisor's label guard (dispatch-authority.ts refuseLabelledTicket): human-only, a Workbench hold label
 * (BULLPEN-282), or labels unreadable.
 */
export type HumanOnlyRefusal = 'human_only' | 'workbench_hold' | 'human_only_unreadable';

export type GuardResult =
  | { ok: true; directiveId: number }
  | { ok: false; reason: 'no_directive' | 'inactive_directive' | 'unknown_project' | 'repo_busy' | 'guarded_run_exclusive' | 'guarded_user_missing' | 'prototype_user_missing' | 'healing_hold' | 'release_waiting' | 'deploy_paused' | 'github_auth_paused' | 'start_unapproved' | 'prototype_limit' | 'keg_token_missing' | 'keg_token_unavailable' | KegProvenanceRefusal | PacerDenial | HeldRefusal | HumanOnlyRefusal };

export interface DispatchInput {
  project: string;
  ticket: string;
  directiveId: number | undefined;
  knownProjects: string[];
  /** BULLPEN-298: runs one repo may hold (config runLimits.perRepo); absent: 1. */
  perRepoRuns?: number;
}

const DIRECTIVE_ZERO_ID = 0;
const DIRECTIVE_ZERO_TEXT = 'Work the Ready queue';
const RUNNING_STATUS = 'running';
/** Mirrors coordinator/self-deploy-record.ts AWAITING_DEPLOY_STATUS (no import: directives stays free of coordinator code). */
const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';

interface DirectiveRow {
  id: number;
  kind: 'direct' | 'standing';
  text: string;
  created_at: string;
  active: number;
  urgent: number;
}

function toDirective(row: DirectiveRow): Directive {
  return { id: row.id, kind: row.kind, text: row.text, createdAt: row.created_at, active: row.active === 1, urgent: row.urgent === 1 };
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
  const row = db.prepare('SELECT id, kind, text, created_at, active, urgent FROM directives WHERE id = ?').get(id);
  return row === undefined ? undefined : toDirective(row as unknown as DirectiveRow);
}

/** The Telegram message a direct directive was created from (text redacted at insert). */
export interface DirectiveSource {
  messageId: number;
  text: string;
}

interface NewDirective {
  kind: 'direct' | 'standing';
  text: string;
  active: boolean;
  source: DirectiveSource | undefined;
}

/** Text is redacted here, at insert, so no registered secret is ever stored in a directive row. */
function insertDirective(db: DatabaseSync, redactor: Redactor, directive: NewDirective): Directive {
  // Ids start above zero: id 0 is reserved for the seeded standing directive.
  const nextId = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM directives').get();
  const id = Number(nextId?.['next'] ?? 1);
  db.prepare('INSERT INTO directives (id, kind, text, created_at, active, source_message_id, source_text) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      id,
      directive.kind,
      redactor.redact(directive.text),
      new Date().toISOString(),
      directive.active ? 1 : 0,
      directive.source?.messageId ?? null,
      directive.source === undefined ? null : redactor.redact(directive.source.text),
    );
  const created = getDirective(db, id);
  if (created === undefined) {
    throw new Error(`Directive ${id} missing after insert`);
  }
  return created;
}

/** An active directive with no recorded source. Not used by Leon (see recordDirectDirective / proposeStandingDirective). */
export function createDirective(db: DatabaseSync, redactor: Redactor, kind: 'direct' | 'standing', text: string): Directive {
  return insertDirective(db, redactor, { kind, text, active: true, source: undefined });
}

/** Kevin's one-off ask, active at once. Callers must have checked the turn was started by Kevin's message `source`. */
export function recordDirectDirective(db: DatabaseSync, redactor: Redactor, text: string, source: DirectiveSource): Directive {
  return insertDirective(db, redactor, { kind: 'direct', text, active: true, source });
}

/** A standing rule is only a proposal: stored inactive until Kevin's `/approve <id>`. */
export function proposeStandingDirective(db: DatabaseSync, redactor: Redactor, text: string): Directive {
  return insertDirective(db, redactor, { kind: 'standing', text, active: false, source: undefined });
}

export function setDirectiveActive(db: DatabaseSync, id: number, active: boolean): void {
  db.prepare('UPDATE directives SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
}

/** Only `owner-commands.ts` calls this, for Kevin's exact `/urgent <id>` and `/urgent <id> off`. */
export function setDirectiveUrgent(db: DatabaseSync, id: number, urgent: boolean): void {
  db.prepare('UPDATE directives SET urgent = ? WHERE id = ?').run(urgent ? 1 : 0, id);
}

export function getDirectiveSource(db: DatabaseSync, id: number): DirectiveSource | undefined {
  const row = db.prepare('SELECT source_message_id, source_text FROM directives WHERE id = ?').get(id);
  if (row === undefined || row['source_message_id'] === null) return undefined;
  return { messageId: Number(row['source_message_id']), text: String(row['source_text'] ?? '') };
}

export function listDirectives(db: DatabaseSync, activeOnly: boolean): Directive[] {
  const where = activeOnly ? 'WHERE active = 1' : '';
  const rows = db.prepare(`SELECT id, kind, text, created_at, active, urgent FROM directives ${where} ORDER BY id`).all();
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

/** Runs in the repo that hold it (running, or awaiting Keg's self-deploy outcome) fill its limit (BULLPEN-298). */
function isRepoBusy(db: DatabaseSync, project: string, perRepoRuns: number): boolean {
  const row = db.prepare('SELECT COUNT(*) AS holding FROM runs WHERE project = ? AND status IN (?, ?)').get(project, RUNNING_STATUS, AWAITING_DEPLOY_STATUS);
  return Number(row?.['holding'] ?? 0) >= repoRunLimit(project, perRepoRuns);
}

function isTicketHeld(db: DatabaseSync, ticket: string): boolean {
  const row = db.prepare('SELECT 1 AS held FROM runs WHERE ticket = ? AND status IN (?, ?) LIMIT 1').get(ticket, RUNNING_STATUS, AWAITING_DEPLOY_STATUS);
  return row !== undefined;
}

/** checkDispatch without its side effect: the same verdict, but the ticket is never linked. */
export function previewDispatch(db: DatabaseSync, input: DispatchInput): GuardResult {
  if (!input.knownProjects.includes(input.project)) {
    return { ok: false, reason: 'unknown_project' };
  }
  // Rechecked here, right before the run is inserted, whatever path asked (BULLPEN-37).
  const holdRefusal = refuseHeldTicket(db, input.ticket, new Date());
  if (holdRefusal !== undefined) return { ok: false, reason: holdRefusal };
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
  if (isTicketHeld(db, input.ticket) || isRepoBusy(db, input.project, input.perRepoRuns ?? 1)) {
    return { ok: false, reason: 'repo_busy' };
  }
  return { ok: true, directiveId: directive.id };
}

/** The binding dispatch guard: previewDispatch's verdict, and on success the ticket is linked to the directive. */
export function checkDispatch(db: DatabaseSync, input: DispatchInput): GuardResult {
  const result = previewDispatch(db, input);
  if (result.ok) linkTicket(db, input.ticket, result.directiveId);
  return result;
}
