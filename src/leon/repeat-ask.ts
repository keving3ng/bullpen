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

/**
 * BULLPEN-53: the event id of the open question a new one would repeat, or undefined. A question is open while Kevin
 * has sent no message since it was asked, it is younger than TICKET_ASK_OPEN_MS, and it was neither answered nor
 * tapped. Two questions repeat each other when they have the same topic (decision name) and are about the same tickets (`ticketsOf`: the ticket field plus the
 * codes in the text, sorted), or, when neither names a ticket, when their words are the same.
 */
export function repeatedAsk(
  db: DatabaseSync, now: Date, question: string, ticket: string | undefined, ticketsOf: (question: string, ticket: string | undefined) => string[], decision?: string,
): number | undefined {
  const lastKevin = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'message' AND actor = ?").get(KEVIN_ACTOR);
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db
    .prepare("SELECT id, ticket, payload FROM events WHERE kind = 'ask' AND id > ? AND ts >= ? ORDER BY id DESC")
    .all(Number(lastKevin?.['id'] ?? 0), since);
  const tickets = ticketsOf(question, ticket);
  for (const row of rows) {
    const id = Number(row['id']);
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const asked = typeof payload['question'] === 'string' ? payload['question'] : '';
    const askedTickets = ticketsOf(asked, typeof row['ticket'] === 'string' ? row['ticket'] : undefined);
    // BULLPEN-193: keyed on ticket and topic: another topic on the same ticket is another question.
    const sameTopic = decisionKeyOf(decision) === (typeof payload['decision'] === 'string' ? payload['decision'] : '');
    const repeats = sameTopic && (tickets.length > 0 || askedTickets.length > 0 ? sameList(tickets, askedTickets) : sameText(asked) === sameText(question));
    if (repeats && !isAnswered(db, id) && !askTapped(db, id)) return id;
  }
  return undefined;
}

/** BULLPEN-193: a question's topic, as stored on its ask: the asker's decision name in one spelling. */
export function decisionKeyOf(key: string | undefined): string {
  return (key ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
}

/**
 * BULLPEN-193: the event id of Kevin's open question with the same key as a new one, or undefined. The key is its
 * tickets (the ticket field plus the codes in the text) and its topic (the decision name); a question naming no ticket
 * matches on a decision name, or else on the same words. Open: unanswered, untapped, younger than TICKET_ASK_OPEN_MS,
 * and on his screen in a message that can still be edited (sent, not settled, inside Telegram's 48 h window).
 */
export function sameKeyAsk(
  db: DatabaseSync, now: Date, question: string, ticket: string | undefined, decision: string | undefined, ticketsOf: (question: string, ticket: string | undefined) => string[],
): number | undefined {
  const since = new Date(now.getTime() - Math.min(TICKET_ASK_OPEN_MS, EDIT_WINDOW_MS)).toISOString();
  const rows = db
    .prepare("SELECT a.id, a.ticket, a.payload FROM events a JOIN notices n ON n.ref = 'ask:' || a.id WHERE a.kind = 'ask' AND a.ts >= ? AND n.sent = 1 AND n.message_id IS NOT NULL AND n.settled IS NULL ORDER BY a.id DESC")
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

/** BULLPEN-200: how long Kevin's answer to a ticket's decision stands against the same question asked again. */
export const ANSWER_STANDS_MS = 30 * 24 * 60 * 60 * 1000;

const REUSED_RESULT = 'ready';

export interface AskedTicket {
  ticket: string;
  fingerprint: string;
  blockerReason: string;
}

/** BULLPEN-200: Kevin's earlier answer to an equivalent question, to show instead of asking him again. */
export interface EarlierAnswer {
  askId: number;
  /** ISO time of his answer. */
  answeredAt: string;
  /** What he chose or wrote (redacted when stored). */
  answer: string;
}

/**
 * BULLPEN-200: Kevin's latest answer, within ANSWER_STANDS_MS, to an earlier question on `ticket` that `equivalent`
 * accepts (it reads the earlier ask's payload and his answer), or undefined. Only his own answers count: an ask
 * Bullpen withdrew because it never reached him was not answered.
 */
export function answeredAsk(
  db: DatabaseSync, now: Date, current: AskedTicket, equivalent: (asked: Record<string, unknown>, answer: string) => boolean,
): EarlierAnswer | undefined {
  const since = new Date(now.getTime() - ANSWER_STANDS_MS).toISOString();
  const rows = db
    .prepare(`SELECT a.id, a.payload AS asked, d.ts, json_extract(d.payload, '$.answer') AS answer FROM events d
      JOIN events a ON a.id = json_extract(d.payload, '$.askEventId') AND a.kind = 'ask'
      WHERE d.kind = 'ticket_decision' AND d.actor = ? AND d.ts >= ? AND upper(a.ticket) = ?
        AND json_extract(d.payload, '$.result') = ? AND json_extract(a.payload, '$.fingerprint') = ? AND json_extract(a.payload, '$.blockerReason') = ?
      ORDER BY d.id DESC`)
    .all(KEVIN_ACTOR, since, current.ticket.toUpperCase(), REUSED_RESULT, current.fingerprint, current.blockerReason);
  for (const row of rows) {
    const answer = row['answer'];
    if (typeof answer !== 'string' || answer.trim() === '') continue;
    const asked = JSON.parse(String(row['asked'])) as Record<string, unknown>;
    if (equivalent(asked, answer)) return { askId: Number(row['id']), answeredAt: String(row['ts']), answer };
  }
  return undefined;
}

/** BULLPEN-200: the earlier answer in one line, for the asker in place of the question. */
export function earlierAnswerLine(ticket: string, earlier: EarlierAnswer): string {
  return `Kevin already answered this decision on ${ticket} on ${earlier.answeredAt.slice(0, 10)} (ask ${earlier.askId}): "${earlier.answer.slice(0, 200)}"`;
}
