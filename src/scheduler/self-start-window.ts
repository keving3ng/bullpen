import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { hasOpenTicketStart } from '../store/ticket-starts.js';
import { hasHumanHold } from '../trusted-start.js';

/**
 * BULLPEN-326: Kevin's exact list of Bullpen tickets that may start without a per-ticket keg-stamper approval, until
 * SELF_START_WINDOW_ENDS. Each entry binds a ticket id to the digest of its current text (ticketFingerprint), so an
 * edited ticket drops off the list. The list is only ever changed by a reviewed commit that Kevin approved by name.
 */
type WindowStartStatus = 'approved' | 'unasked' | 'waiting' | 'unavailable';

export interface SelfStartGrant {
  readonly ticket: string;
  readonly digest: string;
}

export const SELF_START_WINDOW_ENDS = new Date('2026-12-25T07:00:00Z');

export const SELF_START_WINDOW_EVENT = 'self_start_window';

/**
 * Stems matched against the ticket text with every non-letter removed, so "t-o-k-e-n", "log in" and "sign_in" match too.
 * A false match only means Kevin is asked as before.
 */
const SENSITIVE_STEMS: readonly string[] = [
  'approv', 'login', 'logon', 'loggedin', 'loggingin', 'logsin', 'signin', 'signedin', 'signingin', 'signon', 'signoff',
  'secret', 'token', 'cred', 'password', 'passwd', 'passphrase', 'apikey', 'privatekey', 'privkey', 'sshkey', 'keychain',
  'auth', 'trust', 'allowlist', 'whitelist', 'stamper', 'selfstart', 'startwindow', 'permission', 'passcode', 'bearer',
  'keyfile', 'keyring', 'consent', 'sudo', 'ghp', 'privilege', 'impersonat', 'certificate',
];
/** Short words matched whole only (as stems they would match inside ordinary words). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'pat', 'pats', 'otp', 'totp', 'mfa', '2fa', 'sso', 'key', 'keys', 'ssh', 'gpg', 'pgp', 'vault', 'jwt', 'cookie', 'cookies', 'session', 'sessions', 'pin', 'pins', 'cert', 'certs', 'root',
]);
/** Typographic punctuation Kevin's own text uses; any other non-ASCII character left after normalising is sensitive. */
const ALLOWED_NON_ASCII = /[\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2192\u2713\u00D7]/gu;
/** A letter, then a digit or symbol that is not a word separator, then a letter ("lo6in", "t%ken", "s\u20ACcret"). */
const MIXED_WORD = /[a-z][^a-z\s\-_/.:,;()[\]{}'"`#]+[a-z]/;
/** Digits and symbols written for letters ("t0ken", "s3cret", "p@ss"); "1" is tried as both "i" and "l". */
const LOOKALIKES: Readonly<Record<string, string>> = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i', '|': 'l' };

function spellings(text: string): string[] {
  const mapped = text.replace(/[034578@$!|]/g, (char) => LOOKALIKES[char] ?? char);
  return [text, mapped.replace(/1/g, 'i'), mapped.replace(/1/g, 'l')];
}

/**
 * Whether the ticket's text or labels touch approvals, logins, secrets or tokens. Text is decomposed (NFKD) with marks
 * and invisible format characters dropped, so accents, full-width letters and zero-width joins do not hide a word. Any
 * character left outside ASCII (a look-alike such as Cyrillic "о", "ł" or "€") but common typographic punctuation, and
 * any word with a digit or symbol between letters ("lo6in", "t%ken"), counts as sensitive.
 */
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

export const SELF_START_GRANTS: readonly SelfStartGrant[] = [
  { ticket: 'BULLPEN-239', digest: '41ec78f7d9f1f4864335814b1684e99fa1173ed430c9344498dd4c9cd8b74c1c' },
  { ticket: 'BULLPEN-252', digest: 'f1d1fdbf8742790d3d298645e48e0b8995329dd9f5aaafda2b5768b8a3ca2d79' },
  { ticket: 'BULLPEN-253', digest: '3448db05428abca2919b9faecb4c41d6e01cb801114eaac006d1951ca15a85d1' },
  { ticket: 'BULLPEN-267', digest: '91fb0a8cde941cd08cded128e8003c925b396a97f92db93112fa3b688c472221' },
  { ticket: 'BULLPEN-271', digest: '124981cb412ea0d6ed6d89ac2133c1f82713265f998e5a878e1ab5a679c9daba' },
  { ticket: 'BULLPEN-292', digest: 'b05058c2c6477a8912445d52bc6f87a6d891e85deee1b37e52bf67a61d6265cc' },
  { ticket: 'BULLPEN-297', digest: 'fdef63123891d103eed65c6bae8d063e582d1f192f3b5317b665e6c8b7d5a718' },
  { ticket: 'BULLPEN-329', digest: 'ff58ae27466f420428b60168e4bbdceca1b4606b524a4999cb483fdece5e008e' },
  { ticket: 'BULLPEN-344', digest: '9fbaede7cde1d2f452968e46e80d10d337dff1b339adf96e8408b44b4d14807a' },
  { ticket: 'BULLPEN-346', digest: '926207c35486cd2acdff09cdb60251f7d8324ef84f74188587c9adfc47182299' },
];

/**
 * Whether a granted Bullpen ticket may start without its approval now. Refuses: after the window, an unlisted ticket, a
 * text that no longer matches the digest, and any ticket with an open decision (a denial or a pending request, which
 * the status reports as waiting). An approved status is never reached here.
 */
export type WindowTicket = Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'> & {
  readonly id: string;
  readonly digest: string;
  readonly status: WindowStartStatus;
  readonly denied: boolean;
  readonly openRequest: boolean;
};

export function selfStartWindowAllows(grants: readonly SelfStartGrant[], ticket: WindowTicket, now: Date): boolean {
  if (now.getTime() >= SELF_START_WINDOW_ENDS.getTime()) return false;
  if (ticket.status !== 'unasked' || ticket.denied || ticket.openRequest) return false;
  if (!grants.some((grant) => grant.ticket === ticket.id && grant.digest === ticket.digest)) return false;
  try {
    return !hasHumanHold(ticket) && !isSensitiveTicket({ title: '', description: '', acceptance: '', labels: ticket.labels });
  } catch {
    return false;
  }
}

/**
 * Whether a claimed window start may still run: the window is open, no denial is recorded, and the text matches its grant.
 * A read error throws, and the claim is then refused.
 */
export function windowAllowsClaim(db: DatabaseSync, ticket: Omit<WindowTicket, 'status' | 'denied' | 'openRequest'> & { readonly id: string; readonly digest: string }, now: Date): boolean {
  return selfStartWindowAllows(SELF_START_GRANTS, { ...ticket, status: 'unasked', denied: hasRecordedDenial(db, ticket.id), openRequest: hasOpenTicketStart(db, ticket.id) }, now);
}

/** The ticket-start outcomes that record a denial by Kevin (ticket-starts.ts applyDenial), whatever the text now is. */
const DENIAL_STATES = ['denied', 'denied_ticket_changed'] as const;

/**
 * Whether Kevin ever denied this ticket's start, at any text. Kevin's "no" always wins, so a denied ticket never starts
 * in the window. Throws when the record cannot be read; the caller treats that as a refusal.
 */
export function hasRecordedDenial(db: DatabaseSync, ticket: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_start' AND ticket = ? AND json_extract(payload, '$.state') IN (?, ?) LIMIT 1`)
    .get(ticket, DENIAL_STATES[0], DENIAL_STATES[1]);
  return row !== undefined;
}
