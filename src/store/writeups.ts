import type { DatabaseSync } from 'node:sqlite';
import { plainRefs } from '../messaging/plain-refs.js';
import { plainLine } from './ticket-summaries.js';

/**
 * BULLPEN-125: the short note a coordinator writes for Kevin when it finishes a ticket: what changed and why it
 * matters, in two to four plain sentences, with a link to the live thing when there is one. It is stored with the
 * run and shown on the web page. It is coordinator-written text, so it is cleaned when recorded: file names, paths
 * and hashes become plain words (the same rule as Telegram notices), ticket codes and links inside the text are
 * taken out, and a note that holds a token-like string is dropped whole rather than shown.
 */

export const MAX_WRITEUP_SENTENCES = 4;
export const MAX_WRITEUP_CHARS = 700;
const SENTENCE_END = /(?<=[.!?])\s+/;
/** Provider key prefixes, or a long unbroken run of letters, digits and symbols that a person would not write. */
const TOKEN_PREFIXED = /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[bapr]|AKIA|AIza|ey[JK])[-_A-Za-z0-9]{8,}/;
const LONG_OPAQUE = /(?<![\w/.-])(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{28,}(?![\w/-])/;
const SAFE_LINK = /^https?:\/\/[^\s<>"'`]+$/i;
const MAX_LINK_CHARS = 300;

export interface Writeup {
  project: string;
  text: string;
  /** The live thing, when the run named one; only a plain http(s) address is kept. */
  link: string | undefined;
  /** When the write-up was stored (ISO). */
  at: string;
}

export interface WriteupInput {
  runId: string;
  project: string;
  ticket: string;
  text: string;
  link: string | undefined;
  /** Ticket prefixes of Bullpen's projects; the ticket's own is always added by the caller's list. */
  codePrefixes: readonly string[];
  now: Date;
}

/** The note as at most four plain sentences, or undefined when it holds a token-like string or nothing is left. */
export function cleanWriteupText(text: string, codePrefixes: readonly string[]): string | undefined {
  if (TOKEN_PREFIXED.test(text) || LONG_OPAQUE.test(text)) return undefined;
  const flat = plainLine(plainRefs(text), MAX_WRITEUP_CHARS * 2, codePrefixes);
  const sentences = flat.split(SENTENCE_END).filter((sentence) => sentence !== '');
  const kept = sentences.slice(0, MAX_WRITEUP_SENTENCES).join(' ').slice(0, MAX_WRITEUP_CHARS).trim();
  if (kept === '') return undefined;
  return /[.!?]$/.test(kept) ? kept : `${kept}.`;
}

function safeLink(link: string | undefined): string | undefined {
  if (link === undefined || link.length > MAX_LINK_CHARS || !SAFE_LINK.test(link)) return undefined;
  return TOKEN_PREFIXED.test(link) || LONG_OPAQUE.test(link) ? undefined : link;
}

/** Stores the write-up for the run (a second one for the same run replaces it); returns whether one was kept. */
export function recordWriteup(db: DatabaseSync, input: WriteupInput): boolean {
  const text = cleanWriteupText(input.text, [...input.codePrefixes, input.ticket.replace(/-\d+$/, '')]);
  if (text === undefined) return false;
  db.prepare(`INSERT INTO run_writeups (run_id, project, ticket, text, link, at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET text = excluded.text, link = excluded.link, at = excluded.at`)
    .run(input.runId, input.project, input.ticket.toUpperCase(), text, safeLink(input.link) ?? null, input.now.toISOString());
  return true;
}

/** The newest write-ups first. The ticket code and run id stay in the table and out of this view. */
export function listRecentWriteups(db: DatabaseSync, limit: number): Writeup[] {
  const rows = db.prepare('SELECT project, text, link, at FROM run_writeups ORDER BY at DESC, rowid DESC LIMIT ?').all(limit);
  return rows.map((row) => ({
    project: String(row['project']),
    text: String(row['text']),
    link: typeof row['link'] === 'string' ? row['link'] : undefined,
    at: String(row['at']),
  }));
}
