import { isIP } from 'node:net';
import type { Redactor } from '../store/redact.js';

/**
 * The public-content gate for Leon's blog (Task B15). It runs on every public field of a draft when the
 * agent submits it and again right before publishing. A failure names only rule categories, never the
 * matched text: rejection reasons are logged and the blog agent can read the event log.
 */

export type DraftCheck = { ok: true } | { ok: false; reasons: string[] };

/** The public fields of a post, as checked and as published. */
export interface PublicPost {
  title: string;
  slug: string;
  markdown: string;
}

/** Lookarounds, not `\b`: `_` is a word character, so `_10.0.0.5_` (markdown italics) must still match. */
const IPV4_PATTERN = /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/;
/** Candidate IPv6 tokens; `std::vector`-style text is skipped because the token touches letters. */
const IPV6_CANDIDATE_PATTERN = /(?<![0-9A-Za-z:])[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*(?![0-9A-Za-z:])/g;
const TRAILING_DOTS_PATTERN = /\.+$/;
const IPV6_FAMILY = 6;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/** Private hosts and names: each pattern and the category it reports. */
const PRIVATE_NAME_RULES: { pattern: RegExp; reason: string }[] = [
  { pattern: /keglab\.dev/i, reason: 'private host keglab.dev' },
  { pattern: /\.local(?![A-Za-z0-9])/i, reason: 'private host suffix .local' },
  { pattern: /\.lan(?![A-Za-z0-9])/i, reason: 'private host suffix .lan' },
  // Only letters and digits make it another word: `_Jonas_` and `jonas_box` still match.
  { pattern: /(?<![A-Za-z0-9])jonas(?![A-Za-z0-9])/i, reason: 'private name jonas' },
];

/** Credential prefixes, matched anywhere and case-insensitively (fail closed). */
const TOKEN_PREFIXES: readonly string[] = ['sk-ant-', 'ghp_', 'github_pat_', 'hvs.'];

function hasIpv6(text: string): boolean {
  for (const match of text.matchAll(IPV6_CANDIDATE_PATTERN)) {
    const candidate = match[0].replace(TRAILING_DOTS_PATTERN, '');
    if (isIP(candidate) === IPV6_FAMILY) return true;
  }
  return false;
}

function hasRegisteredSecret(text: string, redactor: Redactor): boolean {
  return redactor.redact(text) !== text;
}

function tokenPrefixReasons(text: string): string[] {
  const lower = text.toLowerCase();
  return TOKEN_PREFIXES.filter((prefix) => lower.includes(prefix)).map((prefix) => `token prefix ${prefix}`);
}

function hasPrivateTerm(text: string, privateTerms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return privateTerms.some((term) => term.length > 0 && lower.includes(term.toLowerCase()));
}

/** Parses BULLPEN_BLOG_PRIVATE_TERMS: comma-separated, each trimmed, empty entries ignored. */
export function parsePrivateTerms(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(',').map((term) => term.trim()).filter((term) => term.length > 0);
}

/** Format characters (zero-width space and joiners, soft hyphen, bidi controls): invisible, so they can hide a match. */
const FORMAT_CHARACTERS_PATTERN = /\p{Cf}/gu;

/**
 * The text, plus (when it differs) a copy normalised to NFKC with format characters removed, so
 * full-width digits, ligatures and zero-width characters cannot slip an address, host or secret past the
 * rules. The copy goes after a newline: every rule then sees both forms.
 */
function withNormalisedCopy(text: string): string {
  const normalised = text.normalize('NFKC').replace(FORMAT_CHARACTERS_PATTERN, '');
  return normalised === text ? text : `${text}\n${normalised}`;
}

/**
 * Rejects registered secrets, IPv4 and IPv6 addresses, keglab.dev, .local, .lan, jonas, credential
 * prefixes, email addresses and any of Kevin's private terms. `privateTerms` is required so no caller can
 * forget it.
 */
export function checkDraft(original: string, redactor: Redactor, privateTerms: readonly string[]): DraftCheck {
  const text = withNormalisedCopy(original);
  const reasons: string[] = [];
  if (hasRegisteredSecret(text, redactor)) reasons.push('registered secret');
  if (IPV4_PATTERN.test(text)) reasons.push('ipv4 address');
  if (hasIpv6(text)) reasons.push('ipv6 address');
  for (const rule of PRIVATE_NAME_RULES) {
    if (rule.pattern.test(text)) reasons.push(rule.reason);
  }
  reasons.push(...tokenPrefixReasons(text));
  if (EMAIL_PATTERN.test(text)) reasons.push('email address');
  if (hasPrivateTerm(text, privateTerms)) reasons.push('private term');
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons: [...new Set(reasons)] };
}

/** Every public field of a post, joined, so the title and slug are checked as well as the body. */
export function publicText(post: PublicPost): string {
  return `${post.title}\n${post.slug}\n${post.markdown}`;
}
