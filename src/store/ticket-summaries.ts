import type { DatabaseSync } from 'node:sqlite';

export const MAX_WHAT_CHARS = 160;
export const MAX_WHY_CHARS = 120;
const ELLIPSIS = '…';
const WHY_OPENERS = /^(?:To|So|Because|For|Since)\b/;
const LINK = /\bhttps?:\/\/\S+|\b(?:[\w-]+\.)+[a-z]{2,}\/\S*/gi;
const HANDLE = /(?<![\w.])@\w+/g;

export interface TicketSummary {
  what: string;
  why: string | undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - ELLIPSIS.length).trimEnd()}${ELLIPSIS}`;
}

export function ticketPrefix(ticket: string): string {
  return ticket.replace(/-\d+$/, '');
}

function codePattern(prefixes: readonly string[], flags: string): RegExp | undefined {
  const known = [...new Set(prefixes.filter((prefix) => /^\w+$/.test(prefix)))];
  return known.length === 0 ? undefined : new RegExp(`(?<![\\w-])(?:${known.join('|')})-\\d+(?![\\w-])`, flags);
}

export function findTicketCode(text: string, prefixes: readonly string[]): string | undefined {
  return codePattern(prefixes, 'i')?.exec(text)?.[0];
}

export function findTicketCodes(text: string, prefixes: readonly string[]): string[] {
  const found = text.match(codePattern(prefixes, 'gi') ?? /$^/g) ?? [];
  return [...new Set(found.map((code) => code.toUpperCase()))].sort();
}

export function plainLine(text: string, max: number, codePrefixes: readonly string[]): string {
  const codes = codePattern(codePrefixes, 'gi');
  const flat = text
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .replace(/["“”<>`]/g, "'")
    .replace(LINK, '')
    .replace(HANDLE, '')
    .replace(codes ?? /$^/, '')
    .replace(/\(\s*[,;]\s*/g, '(')
    .replace(/\s?(?:\(\s*\)|\[\s*\])/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/ (?=[,.;:!?)])/g, '')
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '');
  return clip(flat, max);
}

export function cleanTicketSummary(what: string, why: string | undefined, codePrefixes: readonly string[]): TicketSummary | undefined {
  const cleanWhat = plainLine(what, MAX_WHAT_CHARS, codePrefixes);
  if (cleanWhat === '') return undefined;
  const cleanWhy = why === undefined ? '' : plainLine(why, MAX_WHY_CHARS, codePrefixes).replace(WHY_OPENERS, (word) => word.toLowerCase());
  return { what: cleanWhat, why: cleanWhy === '' ? undefined : cleanWhy };
}

export interface SummaryInput {
  ticket: string;
  runId: string;
  what: string;
  why: string | undefined;
  codePrefixes: readonly string[];
  now: Date;
}

export function recordTicketSummary(db: DatabaseSync, input: SummaryInput): void {
  const ticket = input.ticket.toUpperCase();
  const summary = cleanTicketSummary(input.what, input.why, [...input.codePrefixes, ticketPrefix(ticket)]);
  if (summary === undefined) {
    db.prepare('DELETE FROM ticket_summaries WHERE ticket = ?').run(ticket);
    return;
  }
  db.prepare(`INSERT INTO ticket_summaries (ticket, run_id, what, why, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ticket) DO UPDATE SET run_id = excluded.run_id, what = excluded.what, why = excluded.why, at = excluded.at`)
    .run(ticket, input.runId, summary.what, summary.why ?? null, input.now.toISOString());
}

export function ticketSummary(db: DatabaseSync, ticket: string, runId?: string): TicketSummary | undefined {
  const row = db.prepare('SELECT run_id, what, why FROM ticket_summaries WHERE ticket = ?').get(ticket.toUpperCase());
  if (row === undefined || (runId !== undefined && row['run_id'] !== runId)) return undefined;
  const why = row['why'];
  return { what: String(row['what']), why: typeof why === 'string' && why !== '' ? why : undefined };
}

export function summaryPhrase(summary: TicketSummary): string {
  return summary.why === undefined ? summary.what : `${summary.what}, ${summary.why}`;
}

export function plainTitle(title: string | undefined, ticket: string, codePrefixes: readonly string[]): string {
  return title === undefined ? '' : plainLine(title, MAX_WHAT_CHARS, [...codePrefixes, ticketPrefix(ticket.toUpperCase())]);
}
