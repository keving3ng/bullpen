import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-80: one plain-language "what and why" per ticket, so Bullpen's notices about a ticket explain themselves
 * to someone who has forgotten it ("Simple tickets now run on Sonnet instead of Opus", "to stretch the weekly usage
 * budget"). The coordinator writes it once, in its result file's `plain` field, at the end of its run; a later run
 * of the same ticket replaces it. Templates read it here and never call a model.
 *
 * It is coordinator-written text (shaped by ticket text), so it is cleaned when recorded: one line, capped, no
 * quotes or angle brackets that could pass for Bullpen's own words, and no ticket codes. The notifier still
 * redacts it and takes out file names, paths and hashes (BULLPEN-79) like any other notice text.
 */

export const MAX_WHAT_CHARS = 160;
export const MAX_WHY_CHARS = 120;
const ELLIPSIS = '…';
/** A ticket code such as BULLPEN-71 or POUR-9: it means nothing to Kevin. */
const TICKET_CODE = /\b[A-Z][A-Z0-9]*-\d+\b/g;
/** Words that open a "why" clause, lower-cased so it reads on after a comma ("…, to save usage"). */
const WHY_OPENERS = /^(?:To|So|Because|For|Since)\b/;

export interface TicketSummary {
  /** What changed (or what the work is), from Kevin's point of view, as one plain sentence without a full stop. */
  what: string;
  /** Why, as a short clause ("to stretch the weekly usage budget"); undefined when the run gave none. */
  why: string | undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - ELLIPSIS.length).trimEnd()}${ELLIPSIS}`;
}

/**
 * Untrusted text as one plain line for a notice: control characters and whitespace runs become one space,
 * quotes, angle brackets and backticks become single quotes, ticket codes are taken out, and what they leave
 * behind ("()", a doubled space, a space before punctuation) is tidied. Trailing punctuation is dropped.
 */
export function plainLine(text: string, max: number): string {
  const flat = text
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .replace(/["“”<>`]/g, "'")
    .replace(TICKET_CODE, '')
    .replace(/\s?(?:\(\s*\)|\[\s*\])/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/ (?=[,.;:!?)])/g, '')
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '');
  return clip(flat, max);
}

/** The cleaned summary, or undefined when nothing plain is left of `what`. */
export function cleanTicketSummary(what: string, why: string | undefined): TicketSummary | undefined {
  const cleanWhat = plainLine(what, MAX_WHAT_CHARS);
  if (cleanWhat === '') return undefined;
  const cleanWhy = why === undefined ? '' : plainLine(why, MAX_WHY_CHARS).replace(WHY_OPENERS, (word) => word.toLowerCase());
  return { what: cleanWhat, why: cleanWhy === '' ? undefined : cleanWhy };
}

/** Stores (or replaces) the ticket's summary; nothing is stored when nothing plain is left. */
export function recordTicketSummary(db: DatabaseSync, ticket: string, what: string, why: string | undefined, now: Date): void {
  const summary = cleanTicketSummary(what, why);
  if (summary === undefined) return;
  db.prepare(`INSERT INTO ticket_summaries (ticket, what, why, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(ticket) DO UPDATE SET what = excluded.what, why = excluded.why, at = excluded.at`)
    .run(ticket.toUpperCase(), summary.what, summary.why ?? null, now.toISOString());
}

export function ticketSummary(db: DatabaseSync, ticket: string): TicketSummary | undefined {
  const row = db.prepare('SELECT what, why FROM ticket_summaries WHERE ticket = ?').get(ticket.toUpperCase());
  if (row === undefined) return undefined;
  const why = row['why'];
  return { what: String(row['what']), why: typeof why === 'string' && why !== '' ? why : undefined };
}

/**
 * The ticket in one plain phrase for a notice, without a full stop: the summary ("simple tickets now run on Sonnet
 * instead of Opus, to stretch the weekly usage budget"), else the title, quoted as Workbench text
 * ("“Fix login”"), else `unknown`.
 */
export function ticketPhrase(summary: TicketSummary | undefined, title: string | undefined, unknown: string): string {
  if (summary !== undefined) return summary.why === undefined ? summary.what : `${summary.what}, ${summary.why}`;
  const name = title === undefined ? '' : plainLine(title, MAX_WHAT_CHARS);
  return name === '' ? unknown : `“${name}”`;
}
