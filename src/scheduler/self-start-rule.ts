import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ASK_FIRST_LABELS, WORKBENCH_HOLD_LABELS } from '../ask-first-labels.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { hasUnansweredTicketStart } from '../store/ticket-starts.js';
import { TRUSTED_START_CREATORS, isTrustedCreatorStart } from '../trusted-start.js';

export const SELF_START_PROJECT = 'bullpen';
const CHECK_VERSION = 4;
export const SELF_START_EVENT = 'self_start';
export const SELF_START_CHECK_EVENT = 'self_start_check';
export const CHECK_VERDICTS = ['ordinary', 'sensitive', 'unclear'] as const;

export type CheckVerdict = (typeof CHECK_VERDICTS)[number];
export type SelfStartCheck = (ticket: WorkbenchTicket) => Promise<CheckVerdict | 'failed'>;

const MAX_TICKET_CHARS = 30_000;
const UNREADABLE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\uFFFD]/u;
const ASCII_LETTER = /[a-z]/gi;
const FOREIGN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const APPROVAL_MODULE_KEYS: readonly string[] = [
  'selfstartrule', 'selfstartcheck', 'sensitivitycheck', 'trustedstart', 'askfirstlabels', 'ticketstarts', 'autodispatch',
  'dispatchauthority', 'creatorauth', 'ownerrouter', 'triageapproval', 'approvalts', 'triagetap', 'tapts', 'typedstartts',
  'directivests', 'supervisorts', 'heartbeatts', 'preflightts', 'untrustedts', 'telegramts', 'personats', 'promptts', 'projectsjson',
  'reviewrule', 'ticketclose', 'releaseclose', 'releasejob', 'selfdeployrisk', 'reviewerts', 'guardedpush', 'deniedpaths',
];
const DESTRUCTIVE_COMMAND = /\b(drop\s+(table|column|database)|truncate\s+table|rm\s+-(rf|fr))\b/i;
const DECISION_LABEL_KEY = 'needskevin';

function matchKey(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const ASK_LABEL_KEYS: ReadonlySet<string> = new Set(
  [...ASK_FIRST_LABELS, ...WORKBENCH_HOLD_LABELS, 'money', 'public', 'player-data', 'secrets'].map(matchKey),
);

function hasAskLabel(labels: readonly string[]): boolean {
  return labels.map(matchKey).some((key) => ASK_LABEL_KEYS.has(key) || key.startsWith(DECISION_LABEL_KEY));
}

export function ticketText(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>): string {
  return `Title: ${ticket.title}\nLabels: ${ticket.labels.join(', ')}\nDescription:\n${ticket.description}\nAcceptance:\n${ticket.acceptance}`;
}

function asciiLetters(text: string): number {
  return text.match(ASCII_LETTER)?.length ?? 0;
}

export function isReadable(text: string): boolean {
  if (text.length > MAX_TICKET_CHARS || UNREADABLE.test(text)) return false;
  const folded = text.normalize('NFKD');
  return !FOREIGN_LETTER.test(folded) && asciiLetters(folded) === asciiLetters(text.normalize('NFD'));
}

function namesApprovalCode(text: string): boolean {
  const key = matchKey(text);
  return APPROVAL_MODULE_KEYS.some((name) => key.includes(name));
}

function hasTrustedEditor(ticket: WorkbenchTicket): boolean {
  return ticket.textEditedByAuthenticated === true && TRUSTED_START_CREATORS.includes(ticket.textEditedBy ?? '');
}

function fixedRuleAsks(ticket: WorkbenchTicket): boolean {
  const text = ticketText(ticket);
  return !hasTrustedEditor(ticket) || hasAskLabel(ticket.labels) 
    || !isReadable(text) || namesApprovalCode(text) || DESTRUCTIVE_COMMAND.test(text);
}

type CheckedText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>;

export function checkDigest(ticket: CheckedText): string {
  return createHash('sha256').update(JSON.stringify([CHECK_VERSION, ticket.title, ticket.description, ticket.acceptance, [...ticket.labels].sort()])).digest('hex');
}

export function recordedVerdict(db: DatabaseSync, ticket: CheckedText & Pick<WorkbenchTicket, 'id'>): CheckVerdict | undefined {
  const row = db
    .prepare(`SELECT json_extract(payload, '$.verdict') AS verdict FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.digest') = ?
      AND json_extract(payload, '$.verdict') != 'failed' ORDER BY id DESC LIMIT 1`)
    .get(SELF_START_CHECK_EVENT, ticket.id, checkDigest(ticket));
  if (row === undefined) return undefined;
  return CHECK_VERDICTS.find((verdict) => verdict === row['verdict']) ?? 'unclear';
}

export const FAILED_CHECK_RETRY_MS = 60 * 60_000;

export function checkFailedRecently(db: DatabaseSync, ticket: CheckedText & Pick<WorkbenchTicket, 'id'>, now: Date): boolean {
  return db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.digest') = ?
      AND json_extract(payload, '$.verdict') = 'failed' LIMIT 1`)
    .get(SELF_START_CHECK_EVENT, ticket.id, new Date(now.getTime() - FAILED_CHECK_RETRY_MS).toISOString(), checkDigest(ticket)) !== undefined;
}

export function ruleCovers(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  return ticket.projectId === SELF_START_PROJECT && ticket.externalSource !== true && isTrustedCreatorStart(ticket)
    && !hasRecordedDenial(db, ticket.id) && !hasUnansweredTicketStart(db, ticket.id) && !fixedRuleAsks(ticket);
}

export function ruleAllowsClaim(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  return ruleCovers(db, ticket) && recordedVerdict(db, ticket) === 'ordinary';
}

const DENIAL_STATES = ['denied', 'denied_ticket_changed'] as const;

export function hasRecordedDenial(db: DatabaseSync, ticket: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_start' AND ticket = ? AND json_extract(payload, '$.state') IN (?, ?) LIMIT 1`)
    .get(ticket, DENIAL_STATES[0], DENIAL_STATES[1]);
  return row !== undefined;
}
