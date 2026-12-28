import type { DatabaseSync } from 'node:sqlite';
import { refuseHeldTicket } from './holds.js';
import type { HeldRefusal } from './holds.js';
import type { Redactor } from './store/redact.js';
import { AWAITING_DEPLOY_STATUS } from './store/runs.js';
import type { PacerDenial } from './usage/pacer.js';

export interface Directive {
  id: number;
  kind: 'direct' | 'standing';
  text: string;
  createdAt: string;
  active: boolean;
  urgent: boolean;
}

export type KegProvenanceRefusal = 'keg_provenance_required' | 'keg_provenance_unavailable' | 'keg_provenance_mismatch';

export type HumanOnlyRefusal = 'human_only' | 'workbench_hold' | 'human_only_unreadable' | 'held_project' | 'initiative_hold';

export type GuardResult =
  | { ok: true; directiveId: number }
  | { ok: false; reason: 'no_directive' | 'inactive_directive' | 'unknown_project' | 'repo_busy' | 'ticket_running' | 'guarded_run_exclusive' | 'guarded_user_missing' | 'prototype_user_missing' | 'healing_hold' | 'release_waiting' | 'starts_paused' | 'deploy_paused' | 'github_auth_paused' | 'start_unapproved' | 'prototype_limit' | 'keg_token_missing' | 'keg_token_unavailable' | 'infra_branch_token_missing' | 'container_unconfirmed' | 'container_backoff' | 'shutting_down' | 'retry_stopped' | KegProvenanceRefusal | PacerDenial | HeldRefusal | HumanOnlyRefusal };

export interface DispatchInput {
  project: string;
  ticket: string;
  directiveId: number | undefined;
  knownProjects: string[];
  runCeiling?: number;
  onBeckwith?: boolean;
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

function insertDirective(db: DatabaseSync, redactor: Redactor, directive: NewDirective): Directive {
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

export function createDirective(db: DatabaseSync, redactor: Redactor, kind: 'direct' | 'standing', text: string): Directive {
  return insertDirective(db, redactor, { kind, text, active: true, source: undefined });
}

export function recordDirectDirective(db: DatabaseSync, redactor: Redactor, text: string, source: DirectiveSource): Directive {
  return insertDirective(db, redactor, { kind: 'direct', text, active: true, source });
}

export function proposeStandingDirective(db: DatabaseSync, redactor: Redactor, text: string): Directive {
  return insertDirective(db, redactor, { kind: 'standing', text, active: false, source: undefined });
}

export function setDirectiveActive(db: DatabaseSync, id: number, active: boolean): void {
  db.prepare('UPDATE directives SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
}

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

export function linkTicket(db: DatabaseSync, ticket: string, directiveId: number): void {
  db.prepare(
    `INSERT INTO ticket_directive (ticket, directive) VALUES (?, ?)
     ON CONFLICT(ticket) DO UPDATE SET directive = excluded.directive WHERE excluded.directive <> ${DIRECTIVE_ZERO_ID}`,
  ).run(ticket, directiveId);
}

export function getTicketDirective(db: DatabaseSync, ticket: string): number | undefined {
  const row = db.prepare('SELECT directive FROM ticket_directive WHERE ticket = ?').get(ticket);
  return row === undefined ? undefined : Number(row['directive']);
}

function isAtRunCeiling(db: DatabaseSync, runCeiling: number): boolean {
  const row = db.prepare('SELECT COUNT(*) AS holding FROM runs WHERE status IN (?, ?) AND launcher_target IS NULL').get(RUNNING_STATUS, AWAITING_DEPLOY_STATUS);
  return Number(row?.['holding'] ?? 0) >= runCeiling;
}

function isTicketHeld(db: DatabaseSync, ticket: string): boolean {
  const row = db.prepare('SELECT 1 AS held FROM runs WHERE upper(ticket) = upper(?) AND status IN (?, ?) LIMIT 1').get(ticket, RUNNING_STATUS, AWAITING_DEPLOY_STATUS);
  return row !== undefined;
}

export function previewDispatch(db: DatabaseSync, input: DispatchInput): GuardResult {
  if (!input.knownProjects.includes(input.project)) {
    return { ok: false, reason: 'unknown_project' };
  }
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
  if (isTicketHeld(db, input.ticket)) return { ok: false, reason: 'ticket_running' };
  if (input.onBeckwith !== true && isAtRunCeiling(db, input.runCeiling ?? 1)) return { ok: false, reason: 'repo_busy' };
  return { ok: true, directiveId: directive.id };
}

export function checkDispatch(db: DatabaseSync, input: DispatchInput): GuardResult {
  const result = previewDispatch(db, input);
  if (result.ok) linkTicket(db, input.ticket, result.directiveId);
  return result;
}
