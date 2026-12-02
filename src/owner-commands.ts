import type { DatabaseSync } from 'node:sqlite';
import { getDirective, setDirectiveActive } from './directives.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's directive commands, handled in app code before Leon sees the message. Only exact
 * `/approve <id>` and `/revoke <id>` match. The Telegram owner gate already limits callers to Kevin.
 */
const APPROVE_PATTERN = /^\/approve (\d+)$/;
const REVOKE_PATTERN = /^\/revoke (\d+)$/;
const KEVIN_ACTOR = 'kevin';
const READY_QUEUE_DIRECTIVE_ID = 0;

type Command = 'approve' | 'revoke';

function parseCommand(text: string): { command: Command; digits: string } | undefined {
  const approve = APPROVE_PATTERN.exec(text);
  if (approve?.[1] !== undefined) return { command: 'approve', digits: approve[1] };
  const revoke = REVOKE_PATTERN.exec(text);
  if (revoke?.[1] !== undefined) return { command: 'revoke', digits: revoke[1] };
  return undefined;
}

function logAnswer(db: DatabaseSync, redactor: Redactor, command: Command, directiveId: number): void {
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', directive: directiveId, payload: { command, directiveId } });
}

function approve(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (directive.active) return `Directive #${id} is already active.`;
  setDirectiveActive(db, id, true);
  logAnswer(db, redactor, 'approve', id);
  return directive.kind === 'standing' ? `Standing rule #${id} is active.` : `Directive #${id} is active.`;
}

function revoke(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === READY_QUEUE_DIRECTIVE_ID) return `Directive #${id} cannot be revoked.`;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is already inactive.`;
  setDirectiveActive(db, id, false);
  logAnswer(db, redactor, 'revoke', id);
  return `Directive #${id} is revoked.`;
}

/** Returns the reply to send Kevin when `text` is a directive command, or undefined to pass it to Leon. */
export function handleOwnerCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  const parsed = parseCommand(text);
  if (parsed === undefined) return undefined;
  const id = Number(parsed.digits);
  if (!Number.isSafeInteger(id)) return `No directive #${parsed.digits}.`;
  return parsed.command === 'approve' ? approve(db, redactor, id) : revoke(db, redactor, id);
}
