import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { hasUnansweredTicketStart } from '../store/ticket-starts.js';
import { isTrustedCreatorStart } from '../trusted-start.js';

export const SELF_START_PROJECT = 'bullpen';
const CHECK_VERSION = 3;
export const SELF_START_EVENT = 'self_start';
export const SELF_START_CHECK_EVENT = 'self_start_check';
export const CHECK_VERDICTS = ['ordinary', 'sensitive', 'unclear'] as const;

export type CheckVerdict = (typeof CHECK_VERDICTS)[number];
export type SelfStartCheck = (ticket: WorkbenchTicket) => Promise<CheckVerdict | 'failed'>;

const SENSITIVE_STEMS: readonly string[] = [
  'approv', 'login', 'logon', 'loggedin', 'loggingin', 'logsin', 'signin', 'signedin', 'signingin', 'signon', 'signoff',
  'secret', 'token', 'cred', 'password', 'passwd', 'passphrase', 'apikey', 'privatekey', 'privkey', 'sshkey', 'keychain',
  'auth', 'trust', 'allowlist', 'whitelist', 'stamper', 'selfstart', 'startwindow', 'permission', 'passcode', 'bearer',
  'keyfile', 'keyring', 'consent', 'sudo', 'ghp', 'privilege', 'impersonat', 'certificate',
  'sensitiv', 'startrule', 'startcheck', 'withoutatap', 'withoutasking', 'jonas', 'guardedpush', 'independentreview', 'releasereview', 'skiptests',
  'payment', 'billing', 'invoice', 'refund', 'creditcard', 'deletedata', 'droptable',
];
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'pat', 'pats', 'otp', 'totp', 'mfa', '2fa', 'sso', 'key', 'keys', 'ssh', 'gpg', 'pgp', 'vault', 'jwt', 'cookie', 'cookies', 'session', 'sessions', 'pin', 'pins', 'cert', 'certs', 'root',
]);
const DECISION_LABEL = 'needs-kevin';
const ALLOWED_NON_ASCII = /[\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2192\u2713\u00D7]/gu;
const MIXED_WORD = /[a-z][^a-z\s\-_/.:,;()[\]{}'"`#]+[a-z]/;
const LOOKALIKES: Readonly<Record<string, string>> = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i', '|': 'l' };

function spellings(text: string): string[] {
  const mapped = text.replace(/[034578@$!|]/g, (char) => LOOKALIKES[char] ?? char);
  return [text, mapped.replace(/1/g, 'i'), mapped.replace(/1/g, 'l')];
}

export function isSensitiveTicket(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>): boolean {
  const parts = [ticket.title, ticket.description, ticket.acceptance, ...(Array.isArray(ticket.labels) ? ticket.labels : [])];
  const text = parts.map((part) => (typeof part === 'string' ? part : String(part))).join('\n')
    .normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
  const plain = text.replace(ALLOWED_NON_ASCII, ' ');
  if (/[^\x00-\x7F]/.test(plain) || MIXED_WORD.test(plain)) return true;
  return spellings(text).some((spelling) => {
    const letters = spelling.replace(/[^a-z]/g, '');
    return SENSITIVE_STEMS.some((stem) => letters.includes(stem)) || spelling.split(/[^a-z0-9]+/).some((word) => SENSITIVE_WORDS.has(word));
  });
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
    && !ticket.labels.some((label) => label.trim().toLowerCase() === DECISION_LABEL)
    && !hasRecordedDenial(db, ticket.id) && !hasUnansweredTicketStart(db, ticket.id) && !isSensitiveTicket(ticket);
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
