import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { isTrustedCreatorStart } from '../trusted-start.js';

/**
 * BULLPEN-326: Kevin's sprint window (he said yes on 22 Dec 2026, 06:04 UTC). Until `until`, a Bullpen ticket from a creator
 * Keg already trusts (src/trusted-start.ts: authenticated, no human-hold label, labels readable) starts without a
 * keg-stamper approval. Only Bullpen's own project: never Workbench (bench), kegclaude (agentconfig) or any other.
 * A ticket whose title, description, acceptance or labels name approvals, logins, secrets, tokens or the trust gates
 * still asks Kevin, as does one he was already asked about or denied. The dates are code, not config: widening the
 * window is a commit Kevin reviews. The supervisor checks the claimed ticket again, labels included.
 */
export const SELF_START_WINDOW = { from: new Date('2026-12-22T06:04:00Z'), until: new Date('2026-12-25T07:00:00Z') } as const;

/** Event the supervisor logs for each start the window approves. */
export const SELF_START_WINDOW_EVENT = 'self_start_window';

/** Bullpen's own project, by name and Workbench id (SELF_PROJECT; not imported, src/dispatch-authority.ts is a guarded boundary). */
const BULLPEN = 'bullpen';

/**
 * Stems matched against the ticket text with every non-letter removed, so "t-o-k-e-n", "log in" and "sign_in" match too.
 * A false match only means Kevin is asked as before.
 */
const SENSITIVE_STEMS: readonly string[] = [
  'approv', 'login', 'logon', 'loggedin', 'loggingin', 'logsin', 'signin', 'signedin', 'signingin', 'signon', 'signoff',
  'secret', 'token', 'cred', 'password', 'passwd', 'passphrase', 'apikey', 'privatekey', 'privkey', 'sshkey', 'keychain',
  'auth', 'trust', 'allowlist', 'stamper', 'selfstart', 'startwindow', 'permission',
];
/** Short words matched whole only (as stems they would match inside ordinary words). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'pat', 'pats', 'otp', 'totp', 'mfa', '2fa', 'sso', 'key', 'keys', 'ssh', 'gpg', 'pgp', 'vault', 'jwt', 'cookie', 'cookies', 'session', 'sessions',
]);
/** Digits and symbols written for letters ("t0ken", "s3cret", "p@ss"); "1" is tried as both "i" and "l". */
const LOOKALIKES: Readonly<Record<string, string>> = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i', '|': 'l' };

function spellings(text: string): string[] {
  const mapped = text.replace(/[034578@$!|]/g, (char) => LOOKALIKES[char] ?? char);
  return [text, mapped.replace(/1/g, 'i'), mapped.replace(/1/g, 'l')];
}

/**
 * Whether the ticket's text or labels touch approvals, logins, secrets or tokens. Text is decomposed (NFKD) with marks
 * and invisible format characters dropped, so accents, full-width letters and zero-width joins do not hide a word; any
 * letter left outside a–z (a look-alike such as Cyrillic "о" or "ł") counts as sensitive.
 */
export function isSensitiveTicket(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>): boolean {
  const parts = [ticket.title, ticket.description, ticket.acceptance, ...(Array.isArray(ticket.labels) ? ticket.labels : [])];
  const text = parts.map((part) => (typeof part === 'string' ? part : String(part))).join('\n')
    .normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
  if (/(?![a-z])\p{L}/u.test(text)) return true;
  return spellings(text).some((spelling) => {
    const letters = spelling.replace(/[^a-z]/g, '');
    return SENSITIVE_STEMS.some((stem) => letters.includes(stem)) || spelling.split(/[^a-z0-9]+/).some((word) => SENSITIVE_WORDS.has(word));
  });
}

/** Whether keg-stamper ever denied this ticket (any text): the window never starts it, Kevin is asked again. */
export function everDeniedStart(db: DatabaseSync, ticket: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'ticket_start' AND ticket = ? AND json_extract(payload, '$.state') IN ('denied', 'denied_ticket_changed') LIMIT 1")
    .get(ticket) !== undefined;
}

/** Whether the sprint window lets this ticket start without a keg-stamper approval at `now`. */
export function selfStartWindowAllows(
  project: Pick<ProjectConfig, 'name' | 'workbenchProject'>,
  ticket: Pick<WorkbenchTicket, 'projectId' | 'title' | 'description' | 'acceptance' | 'labels' | 'labelsUnreadable' | 'createdBy' | 'createdByAuthenticated'>,
  now: Date,
): boolean {
  const at = now.getTime();
  if (!(at >= SELF_START_WINDOW.from.getTime() && at < SELF_START_WINDOW.until.getTime())) return false;
  if (project.name !== BULLPEN || project.workbenchProject !== BULLPEN || ticket.projectId !== BULLPEN) return false;
  try {
    return isTrustedCreatorStart(ticket) && !isSensitiveTicket(ticket);
  } catch {
    return false; // Malformed labels or text: fail closed, Kevin is asked.
  }
}
