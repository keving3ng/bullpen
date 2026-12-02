import type { DatabaseSync } from 'node:sqlite';
import { flattenDirectiveText } from './directive-notice.js';
import { getDirective, setDirectiveActive } from './directives.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's directive commands, handled in app code before Leon sees the message. Only exact
 * `/approve <id>` and `/revoke <id>` act; anything else that starts like one gets the syntax and
 * never reaches Leon. The Telegram owner gate already limits callers to Kevin. `/revoke 0` is
 * Kevin's kill switch for the Ready-queue authority; `/approve 0` restores it.
 */
const APPROVE_PATTERN = /^\/approve (\d+)$/;
const REVOKE_PATTERN = /^\/revoke (\d+)$/;
const NEAR_MISS_PATTERN = /^\s*\/(approve|revoke)/i;
const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';
const KEVIN_ACTOR = 'kevin';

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
  const label = directive.kind === 'standing' ? 'Standing rule' : 'Directive';
  return `${label} #${id} is active: "${flattenDirectiveText(directive.text)}"`;
}

function revoke(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is already inactive.`;
  setDirectiveActive(db, id, false);
  logAnswer(db, redactor, 'revoke', id);
  return `Directive #${id} is revoked. Reply /approve ${id} to restore it.`;
}

/** Returns the reply to send Kevin when `text` is (or looks like) a directive command, or undefined to pass it to Leon. */
export function handleOwnerCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  const parsed = parseCommand(text);
  if (parsed === undefined) return NEAR_MISS_PATTERN.test(text) ? SYNTAX_REPLY : undefined;
  const id = Number(parsed.digits);
  if (!Number.isSafeInteger(id)) return `No directive #${parsed.digits}.`;
  return parsed.command === 'approve' ? approve(db, redactor, id) : revoke(db, redactor, id);
}
