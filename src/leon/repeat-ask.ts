import type { DatabaseSync } from 'node:sqlite';
import { askTapped } from '../messaging/ask-buttons.js';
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
 * tapped. Two questions repeat each other when they are about the same tickets (`ticketsOf`: the ticket field plus the
 * codes in the text, sorted), or, when neither names a ticket, when their words are the same.
 */
export function repeatedAsk(
  db: DatabaseSync, now: Date, question: string, ticket: string | undefined, ticketsOf: (question: string, ticket: string | undefined) => string[],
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
    const repeats = tickets.length > 0 || askedTickets.length > 0 ? sameList(tickets, askedTickets) : sameText(asked) === sameText(question);
    if (repeats && !isAnswered(db, id) && !askTapped(db, id)) return id;
  }
  return undefined;
}
