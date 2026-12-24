import type { DatabaseSync } from 'node:sqlite';
import { askOptionText, askTappedTickets } from '../messaging/ask-buttons.js';
import { isBareAnswer } from './kevin-words.js';
import { answerFromTap, answerFromTyped, asksSinceKevinSpoke, openTicketAsks } from './ticket-decisions.js';
import type { TicketAnswer } from './ticket-decisions.js';
import type { AnsweredQuestion } from './turn-context.js';

const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

function fromAnswer(answer: TicketAnswer): AnsweredQuestion {
  const tickets = [answer.ask.ticket.toUpperCase()];
  return { tickets, option: answer.answer, ...(answer.closes === undefined ? {} : { closes: answer.closes }) };
}

function fromTap(db: DatabaseSync, tap: { eventId: number; optionIndex: number }, now: Date): AnsweredQuestion {
  const option = askOptionText(db, tap);
  const closes = answerFromTap(db, tap.eventId, tap.optionIndex, now)?.closes;
  return { tickets: askTappedTickets(db, tap), ...(option === undefined ? {} : { option }), ...(closes === undefined ? {} : { closes }) };
}

/** A typed yes or no that code cannot map to an option: it names its tickets, or answers the question just asked. */
function fromBareWords(db: DatabaseSync, text: string, now: Date): AnsweredQuestion {
  const named = [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
  if (named.length > 0) {
    const asked = openTicketAsks(db, now).some((ask) => named.includes(ask.ticket.toUpperCase()));
    return asked ? { tickets: named } : { tickets: named, unasked: true };
  }
  const latest = [...new Set(asksSinceKevinSpoke(db, now).map((ask) => ask.ticket.toUpperCase()))];
  return latest.length > 0 ? { tickets: latest } : { tickets: [], unasked: true };
}

/**
 * BULLPEN-456: the question Kevin's message answers and what it said, or undefined when it is not an answer (an
 * instruction in his own words). Read before the answer is recorded, while the question is still open.
 */
export function kevinAnswer(db: DatabaseSync, message: { text: string; askTap?: { eventId: number; optionIndex: number } }, now: Date): AnsweredQuestion | undefined {
  if (message.askTap !== undefined) return fromTap(db, message.askTap, now);
  const typed = answerFromTyped(db, message.text, now);
  if (typed !== undefined) return fromAnswer(typed);
  return isBareAnswer(message.text) ? fromBareWords(db, message.text, now) : undefined;
}
