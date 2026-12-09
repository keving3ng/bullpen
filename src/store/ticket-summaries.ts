import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-80: one plain-language "what and why" per ticket, so Bullpen's notices about a ticket explain themselves
 * to someone who has forgotten it ("Simple tickets now run on Sonnet instead of Opus", "to stretch the weekly usage
 * budget"). The coordinator writes it once, in its result file's `plain` field, at the end of its run; a later run
 * of the same ticket replaces it. Each summary remembers the run that wrote it, so a notice about one run's
 * self-deploy never shows another run's words. Templates read it here and never call a model.
 *
 * It is coordinator-written text (shaped by ticket text), so it is cleaned when recorded: one line, capped, no
 * quotes or angle brackets that could pass for Bullpen's own words, no links or @handles (a look-alike bot), and
 * no ticket codes of Bullpen's projects. The notifier still redacts it and takes out file names, paths and hashes
 * (BULLPEN-79) like any other notice text.
 */

export const MAX_WHAT_CHARS = 160;
export const MAX_WHY_CHARS = 120;
const ELLIPSIS = '…';
/** Words that open a "why" clause, lower-cased so it reads on after a comma ("…, to save usage"). */
const WHY_OPENERS = /^(?:To|So|Because|For|Since)\b/;
const LINK = /\bhttps?:\/\/\S+|\b(?:[\w-]+\.)+[a-z]{2,}\/\S*/gi;
const HANDLE = /(?<![\w.])@\w+/g;

export interface TicketSummary {
  /** What changed (or what the work is), from Kevin's point of view, as one plain sentence without a full stop. */
  what: string;
  /** Why, as a short clause ("to stretch the weekly usage budget"); undefined when the run gave none. */
  why: string | undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - ELLIPSIS.length).trimEnd()}${ELLIPSIS}`;
}

/** "BULLPEN" from "BULLPEN-71". */
export function ticketPrefix(ticket: string): string {
  return ticket.replace(/-\d+$/, '');
}

/** Ticket codes with one of these prefixes, in any case ("BULLPEN-71", "bullpen-71"); "UTF-8" is not one. */
function codePattern(prefixes: readonly string[], flags: string): RegExp | undefined {
  const known = [...new Set(prefixes.filter((prefix) => /^\w+$/.test(prefix)))];
  return known.length === 0 ? undefined : new RegExp(`(?<![\\w-])(?:${known.join('|')})-\\d+(?![\\w-])`, flags);
}

/** The first ticket code with one of these prefixes in `text`, or undefined. */
export function findTicketCode(text: string, prefixes: readonly string[]): string | undefined {
  return codePattern(prefixes, 'i')?.exec(text)?.[0];
}

/** BULLPEN-53: every ticket code with one of these prefixes in `text`, upper-cased, unique and sorted. */
export function findTicketCodes(text: string, prefixes: readonly string[]): string[] {
  const found = text.match(codePattern(prefixes, 'gi') ?? /$^/g) ?? [];
  return [...new Set(found.map((code) => code.toUpperCase()))].sort();
}

/**
 * Untrusted text as one plain line for a notice: control characters and whitespace runs become one space,
 * quotes, angle brackets and backticks become single quotes, links, @handles and the given projects' ticket
 * codes are taken out, and what they leave behind ("()", a doubled space, a space before punctuation) is tidied.
 * Trailing punctuation is dropped.
 */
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

/** The cleaned summary, or undefined when nothing plain is left of `what`. */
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
  /** Ticket prefixes of Bullpen's projects; the ticket's own is always added. */
  codePrefixes: readonly string[];
  now: Date;
}

/** Stores (or replaces) the ticket's summary; when nothing plain is left, any earlier summary is removed. */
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

/** The ticket's latest summary; with `runId`, only when that run wrote it. */
export function ticketSummary(db: DatabaseSync, ticket: string, runId?: string): TicketSummary | undefined {
  const row = db.prepare('SELECT run_id, what, why FROM ticket_summaries WHERE ticket = ?').get(ticket.toUpperCase());
  if (row === undefined || (runId !== undefined && row['run_id'] !== runId)) return undefined;
  const why = row['why'];
  return { what: String(row['what']), why: typeof why === 'string' && why !== '' ? why : undefined };
}

/** "Simple tickets now run on Sonnet instead of Opus, to stretch the weekly usage budget" (no full stop). */
export function summaryPhrase(summary: TicketSummary): string {
  return summary.why === undefined ? summary.what : `${summary.what}, ${summary.why}`;
}

/** A Workbench title as one clean line without the ticket's own code or those of `codePrefixes`; '' when nothing is left. */
export function plainTitle(title: string | undefined, ticket: string, codePrefixes: readonly string[]): string {
  return title === undefined ? '' : plainLine(title, MAX_WHAT_CHARS, [...codePrefixes, ticketPrefix(ticket.toUpperCase())]);
}
