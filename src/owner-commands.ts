import type { DatabaseSync } from 'node:sqlite';
import { flattenDirectiveText } from './directive-notice.js';
import { getDirective, setDirectiveActive, setDirectiveUrgent } from './directives.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's directive commands, handled in app code before Leon sees the message. Only exact
 * `/approve <id>`, `/revoke <id>`, `/urgent <id>` and `/urgent <id> off` act; anything else that
 * starts like one gets the syntax and never reaches Leon. The Telegram owner gate already limits
 * callers to Kevin. `/revoke 0` is Kevin's kill switch for the Ready-queue authority; `/approve 0`
 * restores it. `/urgent` lets a directive's runs use the overflow API key while usage is paused.
 */
const APPROVE_PATTERN = /^\/approve (\d+)$/;
const REVOKE_PATTERN = /^\/revoke (\d+)$/;
const URGENT_PATTERN = /^\/urgent (\d+)$/;
const URGENT_OFF_PATTERN = /^\/urgent (\d+) off$/;
const NEAR_MISS_PATTERN = /^\s*\/(approve|revoke|urgent)/i;
const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';
const URGENT_SYNTAX_REPLY = 'Use exactly /urgent <id> or /urgent <id> off, for example /urgent 3.';
const URGENT_COMMAND_WORD = 'urgent';
const KEVIN_ACTOR = 'kevin';
/** #0 is the standing Ready-queue authority: Leon dispatches under it, so it can never be urgent. */
const DIRECTIVE_ZERO_ID = 0;
const DIRECTIVE_ZERO_URGENT_REPLY = 'Directive #0 cannot be urgent: it covers the whole Ready queue. Mark the specific directive instead.';

type Command = 'approve' | 'revoke' | 'urgent' | 'urgent_off';

const COMMAND_PATTERNS: { command: Command; pattern: RegExp }[] = [
  { command: 'approve', pattern: APPROVE_PATTERN },
  { command: 'revoke', pattern: REVOKE_PATTERN },
  { command: 'urgent', pattern: URGENT_PATTERN },
  { command: 'urgent_off', pattern: URGENT_OFF_PATTERN },
];

function parseCommand(text: string): { command: Command; digits: string } | undefined {
  for (const { command, pattern } of COMMAND_PATTERNS) {
    const digits = pattern.exec(text)?.[1];
    if (digits !== undefined) return { command, digits };
  }
  return undefined;
}

/** The syntax reply for a near miss, or undefined when `text` does not start like a command. */
function nearMissReply(text: string): string | undefined {
  const word = NEAR_MISS_PATTERN.exec(text)?.[1];
  if (word === undefined) return undefined;
  return word.toLowerCase() === URGENT_COMMAND_WORD ? URGENT_SYNTAX_REPLY : SYNTAX_REPLY;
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

/** Only an active directive other than #0 can be marked urgent. */
function markUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is not active, so it cannot be urgent. Reply /approve ${id} first.`;
  setDirectiveUrgent(db, id, true);
  logAnswer(db, redactor, 'urgent', id);
  return `Directive #${id} is urgent: it may use the overflow API key when the subscription window is exhausted.`;
}

/** Clearing works on an inactive directive too (/revoke leaves the flag; a later /approve would restore it). */
function clearUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  setDirectiveUrgent(db, id, false);
  logAnswer(db, redactor, 'urgent_off', id);
  return `Directive #${id} is no longer urgent: it will not use the overflow API key.`;
}

const HANDLERS: Record<Command, (db: DatabaseSync, redactor: Redactor, id: number) => string> = {
  approve,
  revoke,
  urgent: markUrgent,
  urgent_off: clearUrgent,
};

/** Returns the reply to send Kevin when `text` is (or looks like) a directive command, or undefined to pass it to Leon. */
export function handleOwnerCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  const parsed = parseCommand(text);
  if (parsed === undefined) return nearMissReply(text);
  const id = Number(parsed.digits);
  if (!Number.isSafeInteger(id)) return `No directive #${parsed.digits}.`;
  return HANDLERS[parsed.command](db, redactor, id);
}
