import type { DatabaseSync } from 'node:sqlite';
import { askOptionText, askTappedTickets } from '../messaging/ask-buttons.js';
import { OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import { offerTapTickets } from '../usage/override-offers.js';
import { isBareAnswer, isBareYes } from './kevin-words.js';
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
  const granted = offerTapTickets(db, tap);
  if (granted !== undefined) return { tickets: granted.map((id) => id.toUpperCase()), grant: true, ...(option === undefined ? {} : { option }) };
  const closes = answerFromTap(db, tap.eventId, tap.optionIndex, now)?.closes;
  return { tickets: askTappedTickets(db, tap), ...(option === undefined ? {} : { option }), ...(closes === undefined ? {} : { closes }) };
}

/** A typed "Start now", "Add to the queue" or "Not now" that no open ticket question took: the latest question's tickets. */
function fromTypedOption(db: DatabaseSync, text: string): AnsweredQuestion | undefined {
  const typed = text.trim().replace(/[.!]+$/, '').toLowerCase();
  const option = OUTSIDE_START_OPTIONS.find((candidate) => candidate.toLowerCase() === typed);
  if (option === undefined) return undefined;
  const latest = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'ask'").get()?.['id'];
  const tickets = latest === null || latest === undefined ? [] : askTappedTickets(db, { eventId: Number(latest) });
  return { tickets, option };
}

/** A typed yes or no that code cannot map to an option: it names its tickets, or answers the question just asked. */
function fromBareWords(db: DatabaseSync, text: string, now: Date): AnsweredQuestion {
  const named = [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
  // Only a yes grants anything without a stored question: "no POUR-9" and "yes POUR-9?" allow nothing.
  const unasked: Pick<AnsweredQuestion, 'unasked'> = isBareYes(text) ? { unasked: true } : {};
  if (named.length > 0) {
    const asked = openTicketAsks(db, now).some((ask) => named.includes(ask.ticket.toUpperCase()));
    return { tickets: named, ...(asked ? {} : unasked) };
  }
  const latest = [...new Set(asksSinceKevinSpoke(db, now).map((ask) => ask.ticket.toUpperCase()))];
  return latest.length > 0 ? { tickets: latest } : { tickets: [], ...unasked };
}

/**
 * BULLPEN-456: the question Kevin's message answers and what it said, or undefined when it is not an answer (an
 * instruction in his own words). Read before the answer is recorded, while the question is still open.
 */
export function kevinAnswer(db: DatabaseSync, message: { text: string; askTap?: { eventId: number; optionIndex: number } }, now: Date): AnsweredQuestion | undefined {
  if (message.askTap !== undefined) return fromTap(db, message.askTap, now);
  const typed = answerFromTyped(db, message.text, now);
  if (typed !== undefined) return fromAnswer(typed);
  return fromTypedOption(db, message.text) ?? (isBareAnswer(message.text) ? fromBareWords(db, message.text, now) : undefined);
}
