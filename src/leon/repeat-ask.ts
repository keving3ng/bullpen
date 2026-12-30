import type { DatabaseSync } from 'node:sqlite';
import { askTapped } from '../messaging/ask-buttons.js';
import { EDIT_WINDOW_MS } from '../messaging/notifier.js';
import { isAnswered, TICKET_ASK_OPEN_MS } from './ticket-decisions.js';

const KEVIN_ACTOR = 'kevin';

function sameText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function repeatedAsk(
  db: DatabaseSync, now: Date, question: string, ticket: string | undefined, ticketsOf: (question: string, ticket: string | undefined) => string[], decision?: string,
): number | undefined {
  const lastKevin = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'message' AND actor = ?").get(KEVIN_ACTOR);
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db
    .prepare("SELECT id, ticket, payload FROM events WHERE kind = 'ask' AND json_extract(payload, '$.word') IS NULL AND id > ? AND ts >= ? ORDER BY id DESC")
    .all(Number(lastKevin?.['id'] ?? 0), since);
  const tickets = ticketsOf(question, ticket);
  for (const row of rows) {
    const id = Number(row['id']);
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const asked = typeof payload['question'] === 'string' ? payload['question'] : '';
    const askedTickets = ticketsOf(asked, typeof row['ticket'] === 'string' ? row['ticket'] : undefined);
    const sameTopic = decisionKeyOf(decision) === (typeof payload['decision'] === 'string' ? payload['decision'] : '');
    const repeats = sameTopic && (tickets.length > 0 || askedTickets.length > 0 ? sameList(tickets, askedTickets) : sameText(asked) === sameText(question));
    if (repeats && !isAnswered(db, id) && !askTapped(db, id)) return id;
  }
  return undefined;
}

export function decisionKeyOf(key: string | undefined): string {
  return (key ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
}

export function sameKeyAsk(
  db: DatabaseSync, now: Date, question: string, ticket: string | undefined, decision: string | undefined, ticketsOf: (question: string, ticket: string | undefined) => string[],
): number | undefined {
  const since = new Date(now.getTime() - Math.min(TICKET_ASK_OPEN_MS, EDIT_WINDOW_MS)).toISOString();
  const rows = db
    .prepare("SELECT a.id, a.ticket, a.payload FROM events a JOIN notices n ON n.ref = 'ask:' || a.id WHERE a.kind = 'ask' AND json_extract(a.payload, '$.word') IS NULL AND a.ts >= ? AND n.sent = 1 AND n.message_id IS NOT NULL AND n.settled IS NULL ORDER BY a.id DESC")
    .all(since);
  const tickets = ticketsOf(question, ticket);
  const key = decisionKeyOf(decision);
  for (const row of rows) {
    const id = Number(row['id']);
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const asked = typeof payload['question'] === 'string' ? payload['question'] : '';
    const askedKey = typeof payload['decision'] === 'string' ? payload['decision'] : '';
    const askedTickets = ticketsOf(asked, typeof row['ticket'] === 'string' ? row['ticket'] : undefined);
    const same = tickets.length > 0 || askedTickets.length > 0
      ? sameList(tickets, askedTickets) && key === askedKey
      : (key !== '' && key === askedKey) || (key === '' && askedKey === '' && sameText(asked) === sameText(question));
    if (same && !isAnswered(db, id) && !askTapped(db, id)) return id;
  }
  return undefined;
}

export const ANSWER_STANDS_MS = 30 * 24 * 60 * 60 * 1000;

const REUSED_RESULT = 'ready';

export interface AskedTicket {
  ticket: string;
  fingerprint: string;
  blockerReason: string;
}

export interface EarlierAnswer {
  askId: number;
  answeredAt: string;
  answer: string;
}

function parseAsked(payload: unknown): Record<string, unknown> {
  return JSON.parse(String(payload)) as Record<string, unknown>;
}

export function sameOptions(stored: unknown, offered: readonly string[]): boolean {
  return Array.isArray(stored) && sameList(stored.map(String), offered);
}

export function answeredAsk(
  db: DatabaseSync,
  now: Date,
  current: AskedTicket,
  sameTopic: (asked: Record<string, unknown>) => boolean,
  sameQuestion: (asked: Record<string, unknown>, answer: string) => boolean,
): EarlierAnswer | undefined {
  const since = new Date(now.getTime() - ANSWER_STANDS_MS).toISOString();
  const rows = db
    .prepare(`SELECT a.id, a.payload AS asked, d.ts, json_extract(d.payload, '$.result') AS result, json_extract(d.payload, '$.answer') AS answer,
        json_extract(d.payload, '$.foldedFingerprint') AS folded
      FROM events d
      JOIN events a ON a.id = json_extract(d.payload, '$.askEventId') AND a.kind = 'ask'
      WHERE d.kind = 'ticket_decision' AND d.actor = ? AND d.ts >= ? AND upper(a.ticket) = ?
      ORDER BY d.id DESC`)
    .all(KEVIN_ACTOR, since, current.ticket.toUpperCase());
  const latest = rows.find((row) => sameTopic(parseAsked(row['asked'])));
  if (latest === undefined) return undefined;
  const asked = parseAsked(latest['asked']);
  const answer = latest['answer'];
  const sameText = asked['fingerprint'] === current.fingerprint || latest['folded'] === current.fingerprint;
  const stillSame = sameText && asked['blockerReason'] === current.blockerReason;
  if (latest['result'] !== REUSED_RESULT || !stillSame) return undefined;
  if (typeof answer !== 'string' || answer.trim() === '' || !sameQuestion(asked, answer)) return undefined;
  return { askId: Number(latest['id']), answeredAt: String(latest['ts']), answer };
}

export function earlierAnswerLine(ticket: string, earlier: EarlierAnswer): string {
  return `Kevin already answered this decision on ${ticket} on ${earlier.answeredAt.slice(0, 10)} (ask ${earlier.askId}): "${earlier.answer.slice(0, 200)}"`;
}

const MAX_ANSWERS_PER_TICKET = 2;
const NEVER_CAPPED: ReadonlySet<string> = new Set(['money_or_player_data', 'deleting_data', 'first_time_public']);

export function settledTicketRefusal(db: DatabaseSync, now: Date, ticket: string, newSince: string | undefined, category: string): string | undefined {
  const since = new Date(now.getTime() - ANSWER_STANDS_MS).toISOString();
  const rows = db
    .prepare("SELECT ts, json_extract(payload, '$.answer') AS answer FROM events WHERE kind = 'ticket_decision' AND actor = ? AND ts >= ? AND upper(ticket) = ? AND json_extract(payload, '$.result') = ? ORDER BY id DESC")
    .all(KEVIN_ACTOR, since, ticket, REUSED_RESULT);
  const answers = rows.map((row) => `"${String(row['answer']).slice(0, 200)}" (${String(row['ts']).slice(0, 10)})`);
  if (answers.length === 0 || (newSince !== undefined && (answers.length < MAX_ANSWERS_PER_TICKET || NEVER_CAPPED.has(category)))) return undefined;
  const said = `not sent: Kevin already answered on ${ticket}: ${answers.join(', ')}. Act on what he chose there; it approves no start, release, access, secret or deletion beyond that`;
  if (answers.length >= MAX_ANSWERS_PER_TICKET && !NEVER_CAPPED.has(category)) return `${said}. He is not asked about ${ticket} again: leave it as it is, and if something he has not decided still needs him, put it on a new ticket that states his answers`;
  return `${said}. If this asks something his answer does not cover, call again with new_since_his_answer`;
}
