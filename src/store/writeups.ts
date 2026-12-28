import type { DatabaseSync } from 'node:sqlite';
import { plainRefs } from '../messaging/plain-refs.js';
import { plainLine } from './ticket-summaries.js';

export const MAX_WRITEUP_SENTENCES = 4;
export const MAX_WRITEUP_CHARS = 700;
const SENTENCE_END = /(?<=[.!?])\s+/;
const TOKEN_PREFIXED = /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[bapr]|AKIA|AIza|ey[JK])[-_A-Za-z0-9]{8,}/;
const LONG_OPAQUE = /(?<![\w/.-])(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{28,}(?![\w/-])/;
const SAFE_LINK = /^https?:\/\/[^\s<>"'`]+$/i;
const MAX_LINK_CHARS = 300;

export interface Writeup {
  project: string;
  text: string;
  link: string | undefined;
  at: string;
}

export interface WriteupInput {
  runId: string;
  project: string;
  ticket: string;
  text: string;
  link: string | undefined;
  codePrefixes: readonly string[];
  now: Date;
}

export function carriesToken(text: string): boolean {
  return TOKEN_PREFIXED.test(text) || LONG_OPAQUE.test(text);
}

export function cleanWriteupText(text: string, codePrefixes: readonly string[]): string | undefined {
  if (carriesToken(text)) return undefined;
  const flat = plainLine(plainRefs(text), MAX_WRITEUP_CHARS * 2, codePrefixes);
  const sentences = flat.split(SENTENCE_END).filter((sentence) => sentence !== '');
  const kept = sentences.slice(0, MAX_WRITEUP_SENTENCES).join(' ').slice(0, MAX_WRITEUP_CHARS).trim();
  if (kept === '') return undefined;
  return /[.!?]$/.test(kept) ? kept : `${kept}.`;
}

function safeLink(link: string | undefined): string | undefined {
  if (link === undefined || link.length > MAX_LINK_CHARS || !SAFE_LINK.test(link)) return undefined;
  return carriesToken(link) ? undefined : link;
}

export function recordWriteup(db: DatabaseSync, input: WriteupInput): boolean {
  const text = cleanWriteupText(input.text, [...input.codePrefixes, input.ticket.replace(/-\d+$/, '')]);
  if (text === undefined) return false;
  db.prepare(`INSERT INTO run_writeups (run_id, project, ticket, text, link, at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET text = excluded.text, link = excluded.link, at = excluded.at`)
    .run(input.runId, input.project, input.ticket.toUpperCase(), text, safeLink(input.link) ?? null, input.now.toISOString());
  return true;
}

export function listRecentWriteups(db: DatabaseSync, limit: number): Writeup[] {
  const rows = db
    .prepare(
      'SELECT run_writeups.project, text, link, runs.ended_at AS at FROM run_writeups JOIN runs ON runs.id = run_writeups.run_id '
        + "WHERE runs.status = 'done' ORDER BY runs.ended_at DESC, run_writeups.rowid DESC LIMIT ?",
    )
    .all(limit);
  return rows.map((row) => ({
    project: String(row['project']),
    text: String(row['text']),
    link: typeof row['link'] === 'string' ? row['link'] : undefined,
    at: String(row['at']),
  }));
}
