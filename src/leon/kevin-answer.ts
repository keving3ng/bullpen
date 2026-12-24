import type { DatabaseSync } from 'node:sqlite';
import { askOptionText, askRecommendedOption, askTappedTickets } from '../messaging/ask-buttons.js';
import { ADD_TO_QUEUE_OPTION, OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import { offerTapTickets } from '../usage/override-offers.js';
import { isBareAnswer, isBareYes, isReleaseWording, isStartInstruction, negatesOrDefers } from './kevin-words.js';
import { answerFromTap, answerFromTyped, asksSinceKevinSpoke, closingStatus, isHoldOption, latestAskIds, openTicketAsks, storedTicketAsk } from './ticket-decisions.js';
import type { TicketAnswer } from './ticket-decisions.js';
import type { AnsweredQuestion } from './turn-context.js';

/**
 * BULLPEN-456: which question Kevin's message answers and what it said. Everything here only narrows what the turn may
 * do, so a reading that is unsure allows nothing.
 */

const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const SAYS_NO = /^(?:no|nope)\b/i;
/** A verb that acts straight on a ticket ("do BENCH-1", "yes, go with BENCH-1"), not "go ahead" or "do it". */
const ORDERS_WORK = /^(?:(?:yes|yep|yeah|ok|okay|please)[\s,]+)*(?:do|go with|ship)\s+[A-Z][A-Z0-9]*-\d+(?:\s+(?:now|please))*[.!\s]*$/i;
/** Words that make a short message an instruction of its own, not a reply to the question just asked. */
const ACTS_ON_TICKETS = /\b(?:start|run|dispatch|queue|add|release|lift|unblock|cancel|close|drop|hold|pause|stop|build|make|create|file)\b/i;
/** A message this short that names no ticket, sent right after a question, is a reply to it. */
const SHORT_REPLY_WORDS = 4;

function ticketIds(text: string): string[] {
  return [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
}

function optionWords(text: string): string {
  return text.replace(TICKET_ID, ' ').toLowerCase().replace(/[\s:,.!]+/g, ' ').trim();
}

/** An option that waits or says no asks for no work, so it records no directive either. */
function chosen(option: string | undefined): Pick<AnsweredQuestion, 'option' | 'declined'> {
  if (option === undefined) return {};
  return isHoldOption(option) || SAYS_NO.test(option) ? { option, declined: true } : { option };
}

function fromAnswer(answer: TicketAnswer): AnsweredQuestion {
  const tickets = [answer.ask.ticket.toUpperCase()];
  return answer.closes === undefined ? { tickets, ...chosen(answer.answer) } : { tickets, option: answer.answer, closes: answer.closes };
}

/**
 * The chosen option of a question, about the tickets it names. A question stored with a ticket closes it only as that
 * record says (`stored`); one with no ticket field closes its single ticket when the option plainly says so.
 */
function fromOption(db: DatabaseSync, eventId: number, option: string | undefined, stored: TicketAnswer | undefined, typedIds: string[] = []): AnsweredQuestion {
  // Tickets he names narrow the question's own.
  const tickets = typedIds.length > 0 ? typedIds : askTappedTickets(db, { eventId });
  // An option that names one of the question's tickets says which one it closes.
  const [named, more] = option === undefined ? [] : ticketIds(option);
  const sole = tickets.length === 1 ? tickets[0] : undefined;
  const about = named !== undefined && more === undefined && tickets.includes(named) ? named : sole;
  const only = storedTicketAsk(db, eventId) === undefined ? about : undefined;
  const closes = stored?.closes ?? (only === undefined || option === undefined ? undefined : closingStatus(option, only));
  // An option that closes the ticket is a decision, not a refusal.
  return closes === undefined || option === undefined ? { tickets, ...chosen(option) } : { tickets, option, closes };
}

function fromTap(db: DatabaseSync, tap: { eventId: number; optionIndex: number }, now: Date): AnsweredQuestion {
  const option = askOptionText(db, tap);
  const granted = offerTapTickets(db, tap);
  if (granted !== undefined) return { tickets: granted.map((id) => id.toUpperCase()), grant: true, ...chosen(option) };
  return fromOption(db, tap.eventId, option, answerFromTap(db, tap.eventId, tap.optionIndex, now));
}

/**
 * A typed option that no ticket question took: it answers the one question asked since Kevin last spoke that offers it.
 * A stale or ambiguous one allows nothing.
 */
function fromTypedOption(db: DatabaseSync, text: string): AnsweredQuestion | undefined {
  const typed = optionWords(text);
  const matches = latestAskIds(db).flatMap((eventId) => {
    for (let index = 0; ; index += 1) {
      const option = askOptionText(db, { eventId, optionIndex: index });
      if (option === undefined) return [];
      if (optionWords(option) === typed) return [{ eventId, option }];
    }
  });
  const named = ticketIds(text);
  // Naming a ticket no matching question is about makes it an instruction in his own words ("cancel BENCH-2").
  // An option that names tickets matches only those ids: "release BENCH-21" is not "Release BENCH-20".
  const about = matches.filter((match) => {
    const offered = ticketIds(match.option);
    const sameIds = named.length === 0 || offered.length === 0 || (offered.length === named.length && offered.every((id) => named.includes(id)));
    return sameIds && named.every((id) => askTappedTickets(db, { eventId: match.eventId }).includes(id));
  });
  const [match, other] = about;
  if (match === undefined) {
    const stale = named.length === 0 && OUTSIDE_START_OPTIONS.some((option) => optionWords(option) === typed);
    return stale ? { tickets: [], declined: true } : undefined;
  }
  return other === undefined ? fromOption(db, match.eventId, match.option, undefined, named) : { tickets: [], declined: true };
}

/** A typed yes to a question with no ticket field picks "Add to the queue" only when that is what it recommended. */
function yesToRecommendation(db: DatabaseSync, named: string[]): AnsweredQuestion | undefined {
  const [eventId, other] = latestAskIds(db);
  if (eventId === undefined || other !== undefined || storedTicketAsk(db, eventId) !== undefined) return undefined;
  const tickets = askTappedTickets(db, { eventId });
  const recommended = askRecommendedOption(db, eventId);
  if (recommended !== ADD_TO_QUEUE_OPTION || tickets.length === 0 || !named.every((id) => tickets.includes(id))) return undefined;
  return { tickets: named.length > 0 ? named : tickets, option: recommended };
}

/** The tickets of the questions a typed yes or no with these ids, or none, could be answering. */
function askedTickets(db: DatabaseSync, named: string[], now: Date): string[] {
  const latest = latestAskIds(db).flatMap((eventId) => askTappedTickets(db, { eventId }));
  if (named.length === 0) return [...new Set([...latest, ...asksSinceKevinSpoke(db, now).map((ask) => ask.ticket.toUpperCase())])];
  const open = [...latest, ...openTicketAsks(db, now).map((ask) => ask.ticket.toUpperCase())];
  return named.some((id) => open.includes(id)) ? named : [];
}

/** A typed yes or no that code cannot map to an option. */
function fromBareWords(db: DatabaseSync, text: string, now: Date): AnsweredQuestion {
  const named = ticketIds(text);
  const yes = isBareYes(text);
  const recommended = yes ? yesToRecommendation(db, named) : undefined;
  if (recommended !== undefined) return recommended;
  const asked = askedTickets(db, named, now);
  // A yes to a stored question that picks no option, and a no, allow nothing.
  if (asked.length > 0) return { tickets: asked, declined: true };
  return { tickets: named, ...(yes ? { unasked: true } : { declined: true }) };
}

/** "Absolutely", "not yet", "nah": a short reply to the question just asked counts for no other ticket. */
function shortReply(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  if (ticketIds(text).length > 0 || text.trim().split(/\s+/).length > SHORT_REPLY_WORDS) return undefined;
  const asked = askedTickets(db, [], now);
  return asked.length === 0 || ACTS_ON_TICKETS.test(text) ? undefined : { tickets: asked };
}

/**
 * The answer in Kevin's message, or undefined when it is an instruction in his own words. Read before the answer is
 * recorded, while the question is still open.
 */
export function kevinAnswer(db: DatabaseSync, message: { text: string; askTap?: { eventId: number; optionIndex: number } }, now: Date): AnsweredQuestion | undefined {
  if (message.askTap !== undefined) return fromTap(db, message.askTap, now);
  const typed = answerFromTyped(db, message.text, now);
  if (typed !== undefined) return fromAnswer(typed);
  const [ticket, another] = ticketIds(message.text);
  const oneTicket = another === undefined ? ticket : undefined;
  if (oneTicket !== undefined && isStartInstruction(message.text, oneTicket)) return undefined;
  const option = fromTypedOption(db, message.text);
  if (option !== undefined) return option;
  // "accept it as is" about one ticket is a release in his own words, limited to that ticket.
  if (oneTicket !== undefined && isReleaseWording(message.text)) return { tickets: [oneTicket], unasked: true };
  if (isBareAnswer(message.text)) {
    const ordered = oneTicket !== undefined && ORDERS_WORK.test(message.text.trim()) && !negatesOrDefers(message.text);
    return ordered && askedTickets(db, [oneTicket], now).length === 0 ? undefined : fromBareWords(db, message.text, now);
  }
  return shortReply(db, message.text, now);
}
