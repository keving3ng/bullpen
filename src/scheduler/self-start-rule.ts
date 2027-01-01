import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ASK_FIRST_LABELS, WORKBENCH_HOLD_LABELS } from '../ask-first-labels.js';
import { isCheckFiled } from '../check-filing.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { DESTRUCTIVE_SQL } from '../selfdeploy/risk.js';
import { hasUnansweredTicketStart } from '../store/ticket-starts.js';
import { TRUSTED_START_CREATORS, hasHumanHold, hasTrustedCreator } from '../trusted-start.js';

const SELF_START_PROJECT_NAMES: Readonly<Record<string, string>> = { bullpen: 'bullpen', bench: 'workbench' };
const FILING_VERSION = 4;
const VERDICT_VERSION = 6;
const RELEASE_REVIEWER = 'bullpen-release';
export const RELEASE_ACTOR = 'release';
export const REVIEWER_FILED_STAGES = { finding: 'release_finding_filed', blocker: 'release_blocker_filed' } as const;
export const SELF_START_EVENT = 'self_start';
export const SELF_START_CHECK_EVENT = 'self_start_check';
export const CHECK_VERDICTS = ['ordinary', 'sensitive', 'unclear'] as const;

export type CheckVerdict = (typeof CHECK_VERDICTS)[number];
export type SelfStartCheck = (ticket: WorkbenchTicket) => Promise<CheckVerdict | 'failed'>;

const MAX_TICKET_CHARS = 30_000;
const UNREADABLE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\uFFFD]/u;
const ASCII_LETTER = /[a-z]/gi;
const FOREIGN_LETTER = /(?![A-Za-zßæÆœŒ])\p{L}/u;
const COMBINING_MARK = /\p{M}/gu;
const HIDDEN_IN_COMMANDS = /[\p{M}\p{Default_Ignorable_Code_Point}]|\\\r?\n/gu;
const RM_COMMAND = /\brm\b/i;
const RM_RECURSIVE_OR_FORCE_FLAG = /\s['"`]?-(?:[a-z]*[rf][a-z]*|-[rf][a-z]*)(?![\w-])/i;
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

export function selfStartProjectOf(ticket: Pick<WorkbenchTicket, 'projectId'>): string | undefined {
  return Object.hasOwn(SELF_START_PROJECT_NAMES, ticket.projectId) ? SELF_START_PROJECT_NAMES[ticket.projectId] : undefined;
}

export function ticketText(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>): string {
  return `Title: ${ticket.title}\nLabels: ${ticket.labels.join(', ')}\nDescription:\n${ticket.description}\nAcceptance:\n${ticket.acceptance}`;
}

function asciiLetters(text: string): number {
  return text.match(ASCII_LETTER)?.length ?? 0;
}

export function isReadable(text: string): boolean {
  if (text.length > MAX_TICKET_CHARS || UNREADABLE.test(text)) return false;
  const folded = text.normalize('NFKD').replace(COMBINING_MARK, '');
  return !FOREIGN_LETTER.test(folded) && asciiLetters(folded) === asciiLetters(text.normalize('NFD'));
}

function namesDestructiveCommand(text: string): boolean {
  const command = text.normalize('NFKD').replace(HIDDEN_IN_COMMANDS, '');
  return DESTRUCTIVE_SQL.test(command) || command.split('\n').some(removesRecursivelyOrByForce);
}

function removesRecursivelyOrByForce(line: string): boolean {
  const start = line.search(RM_COMMAND);
  return start >= 0 && RM_RECURSIVE_OR_FORCE_FLAG.test(line.slice(start));
}

function hasTrustedEditor(ticket: WorkbenchTicket): boolean {
  return ticket.textEditedByAuthenticated === true && TRUSTED_START_CREATORS.includes(ticket.textEditedBy ?? '');
}

type CheckedText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>;

function textDigest(version: number, ticket: CheckedText): string {
  return createHash('sha256').update(JSON.stringify([version, ticket.title, ticket.description, ticket.acceptance, [...ticket.labels].sort()])).digest('hex');
}

export function checkDigest(ticket: CheckedText): string {
  return textDigest(FILING_VERSION, ticket);
}

export function verdictDigest(ticket: CheckedText): string {
  return textDigest(VERDICT_VERSION, ticket);
}

function isUntouchedByOthersThanReviewer(ticket: WorkbenchTicket): boolean {
  return ticket.createdBy === RELEASE_REVIEWER && ticket.createdByAuthenticated === true
    && ticket.textEditedBy === RELEASE_REVIEWER && ticket.textEditedByAuthenticated === true;
}

export function isReviewerFiled(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  if (selfStartProjectOf(ticket) === undefined || !isUntouchedByOthersThanReviewer(ticket)) return false;
  const filings = db
    .prepare(`SELECT json_extract(payload, '$.digest') AS digest FROM events WHERE kind = 'deploy' AND actor = ?
      AND json_extract(payload, '$.stage') IN (?, ?) AND json_extract(payload, '$.filed') = ? ORDER BY id`)
    .all(RELEASE_ACTOR, REVIEWER_FILED_STAGES.finding, REVIEWER_FILED_STAGES.blocker, ticket.id);
  const filedDigest = filings.map((row) => row['digest']).find((digest) => typeof digest === 'string');
  return filings.length > 0 && (filedDigest === undefined || filedDigest === checkDigest(ticket));
}

export function isBullpenFiled(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  return isReviewerFiled(db, ticket) || (selfStartProjectOf(ticket) !== undefined && isCheckFiled(db, ticket));
}

export interface RecordedCheck {
  verdict: CheckVerdict;
  topic: string | undefined;
}

export function recordedCheck(db: DatabaseSync, ticket: CheckedText & Pick<WorkbenchTicket, 'id'>): RecordedCheck | undefined {
  const row = db
    .prepare(`SELECT json_extract(payload, '$.verdict') AS verdict, json_extract(payload, '$.topic') AS topic FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.digest') = ?
      AND json_extract(payload, '$.verdict') != 'failed' ORDER BY id DESC LIMIT 1`)
    .get(SELF_START_CHECK_EVENT, ticket.id, verdictDigest(ticket));
  if (row === undefined) return undefined;
  const verdict = CHECK_VERDICTS.find((known) => known === row['verdict']) ?? 'unclear';
  return { verdict, topic: typeof row['topic'] === 'string' ? row['topic'] : undefined };
}

export function recordedVerdict(db: DatabaseSync, ticket: CheckedText & Pick<WorkbenchTicket, 'id'>): CheckVerdict | undefined {
  return recordedCheck(db, ticket)?.verdict;
}

export const FAILED_CHECK_RETRY_MS = 60 * 60_000;

export function checkFailedRecently(db: DatabaseSync, ticket: CheckedText & Pick<WorkbenchTicket, 'id'>, now: Date): boolean {
  return db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.digest') = ?
      AND json_extract(payload, '$.verdict') = 'failed' LIMIT 1`)
    .get(SELF_START_CHECK_EVENT, ticket.id, new Date(now.getTime() - FAILED_CHECK_RETRY_MS).toISOString(), verdictDigest(ticket)) !== undefined;
}

type FixedRule = readonly [name: string, holds: () => boolean];

export function fixedRuleHolding(db: DatabaseSync, ticket: WorkbenchTicket): string | undefined {
  const bullpenFiled = (): boolean => isBullpenFiled(db, ticket);
  const rules: readonly FixedRule[] = [
    ['only Bullpen and Workbench tickets start by rule', () => selfStartProjectOf(ticket) === undefined],
    ['the ticket came from outside', () => ticket.externalSource === true],
    ['a label keeps it for Kevin, or its labels cannot be read', () => hasHumanHold(ticket)],
    ['the creator is not trusted', () => !hasTrustedCreator(ticket) && !bullpenFiled()],
    ['Kevin denied a start before', () => hasRecordedDenial(db, ticket.id)],
    ['the last text editor is not trusted', () => !hasTrustedEditor(ticket) && !bullpenFiled()],
    ['a label asks Kevin first', () => hasAskLabel(ticket.labels)],
    ['the text has unreadable characters or is too long', () => !isReadable(ticketText(ticket))],
    ['the text names a destructive command', () => namesDestructiveCommand(ticketText(ticket))],
  ];
  return rules.find(([, holds]) => holds())?.[0];
}

export function ruleCovers(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  return fixedRuleHolding(db, ticket) === undefined && !hasUnansweredTicketStart(db, ticket.id);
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
