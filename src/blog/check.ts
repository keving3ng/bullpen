import { isIP } from 'node:net';
import type { Redactor } from '../store/redact.js';

export type DraftCheck = { ok: true } | { ok: false; reasons: string[] };

export interface PublicPost {
  title: string;
  slug: string;
  markdown: string;
}

const IPV4_PATTERN = /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/;
const IPV6_CANDIDATE_PATTERN = /(?<![0-9A-Za-z:])[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*(?![0-9A-Za-z:])/g;
const TRAILING_DOTS_PATTERN = /\.+$/;
const IPV6_FAMILY = 6;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

const PRIVATE_NAME_RULES: { pattern: RegExp; reason: string }[] = [
  { pattern: /keglab\.dev/i, reason: 'private host keglab.dev' },
  { pattern: /\.local(?![A-Za-z0-9])/i, reason: 'private host suffix .local' },
  { pattern: /\.lan(?![A-Za-z0-9])/i, reason: 'private host suffix .lan' },
  { pattern: /(?<![A-Za-z0-9])jonas(?![A-Za-z0-9])/i, reason: 'private name jonas' },
];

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

export function parsePrivateTerms(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(',').map((term) => term.trim()).filter((term) => term.length > 0);
}

const FORMAT_CHARACTERS_PATTERN = /\p{Cf}/gu;

function withNormalisedCopy(text: string): string {
  const normalised = text.normalize('NFKC').replace(FORMAT_CHARACTERS_PATTERN, '');
  return normalised === text ? text : `${text}\n${normalised}`;
}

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

export function publicText(post: PublicPost): string {
  return `${post.title}\n${post.slug}\n${post.markdown}`;
}
