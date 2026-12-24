import type { DatabaseSync } from 'node:sqlite';
import { askOptions, askOptionText, askRecommendedOption, askTappedTickets } from '../messaging/ask-buttons.js';
import { ADD_TO_QUEUE_OPTION, NOT_NOW_OPTION, OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import { offerTapTickets } from '../usage/override-offers.js';
import { isBareAnswer, isBareYes, isReleaseWording, isStartInstruction, negatesOrDefers } from './kevin-words.js';
import { answerFromTap, answerFromTyped, asksSinceKevinSpoke, closingStatus, isHoldOption, latestAskIds, openTicketAsks, storedTicketAsk } from './ticket-decisions.js';
import type { TicketAnswer } from './ticket-decisions.js';
import type { AnsweredQuestion } from './turn-context.js';

/**
 * BULLPEN-456: which question Kevin's message answers and what it said. Everything here only narrows what the turn may
 * do, so a reading that is unsure allows nothing.
 */

const LEADING_YES = /^yes[\s,:]+/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const SAYS_NO = /^(?:no|nope|nah)\b/i;
/**
 * The whole message is a refusal: "no, don't start BENCH-1 yet", "leave that one for now". Like a start instruction, it
 * is matched whole: a message that says anything else is read as his own words.
 */
/** Every unit starts with its space, so the words are matched with one in front. */
const WHOLE_REFUSAL = /^(?: please)?(?: (?:no|nope|nah|not yet|not now|hold off))?(?: please)?(?: (?:don['’]?t|do not) (?:start|run|do|queue)(?: (?:it|this|that|#))?| leave (?:it|this|that|#)(?: one)?(?: alone)?)?(?: (?:yet|now|for now|please|#))*$/;
const REFUSAL: Pick<AnsweredQuestion, 'declined' | 'no'> = { declined: true, no: true };
/** A verb that acts straight on a ticket ("do BENCH-1", "yes, go with BENCH-1"), not "go ahead" or "do it". */
const ORDERS_WORK = /^(?:(?:yes|yep|yeah|ok|okay|please)[\s,]+)*(?:do|go with|ship)\s+[A-Z][A-Z0-9]*-\d+(?:\s+(?:now|please))*[.!\s]*$/i;
/** A message this short that names no ticket, sent right after a question, can only be a reply to it. */
const SHORT_REPLY_WORDS = 4;

function ticketIds(text: string): string[] {
  return [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
}

function optionWords(text: string): string {
  return text.replace(TICKET_ID, ' ').toLowerCase().replace(/[\s:,.!]+/g, ' ').trim();
}

/** An option that waits or says no asks for no work, so it records no directive either. */
function chosen(option: string | undefined): Pick<AnsweredQuestion, 'option' | 'declined' | 'no'> {
  if (option === undefined) return {};
  return isHoldOption(option) || SAYS_NO.test(optionWords(option)) ? { option, ...REFUSAL } : { option };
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
  const closes = stored?.closes ?? (only === undefined || option === undefined ? undefined : closingStatus(option.replace(LEADING_YES, ''), only));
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
function fromTypedOption(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  const typed = optionWords(text);
  const matches = latestAskIds(db).flatMap((eventId) => askOptions(db, eventId).filter((option) => optionWords(option) === typed).map((option) => ({ eventId, option })));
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
    // "Not now" refuses whatever it names; a stale "Start now" with no id approves nothing.
    if (typed === optionWords(NOT_NOW_OPTION)) return { tickets: named.length > 0 ? named : askedTickets(db, [], now), ...REFUSAL };
    const stale = named.length === 0 && OUTSIDE_START_OPTIONS.some((option) => optionWords(option) === typed);
    return stale ? { tickets: [], ...REFUSAL } : undefined;
  }
  if (other === undefined) return fromOption(db, match.eventId, match.option, undefined, named);
  // Two questions offer it: nothing is allowed, and a refusal counts against both.
  return SAYS_NO.test(optionWords(match.option)) || isHoldOption(match.option) ? { tickets: askedTickets(db, named, now), ...REFUSAL } : { tickets: [], declined: true };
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
  const unpicked: Pick<AnsweredQuestion, 'declined' | 'no'> = !yes && (negatesOrDefers(text) || SAYS_NO.test(text.trim())) ? REFUSAL : { declined: true };
  if (asked.length > 0) return { tickets: asked, ...unpicked };
  return { tickets: named, ...(yes ? { unasked: true } : unpicked) };
}

/** "Not yet", "nah", "don't": a short refusal just after a question counts for no other ticket and records no work. */
function shortRefusal(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  const short = ticketIds(text).length === 0 && text.trim().split(/\s+/).length <= SHORT_REPLY_WORDS;
  if (!short || !(negatesOrDefers(text) || SAYS_NO.test(text.trim()))) return undefined;
  const asked = askedTickets(db, [], now);
  return asked.length === 0 ? undefined : { tickets: asked, ...REFUSAL };
}

/** A typed refusal counts against the tickets it names, or else the question just asked. */
function typedRefusal(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  const words = text.replace(TICKET_ID, '#').toLowerCase().replace(/[\s,.:;!-]+/g, ' ').trim().replace(/^# /, '');
  if (words === '' || words === '#' || !WHOLE_REFUSAL.test(` ${words}`)) return undefined;
  const named = ticketIds(text);
  const tickets = named.length > 0 ? named : askedTickets(db, [], now);
  return tickets.length === 0 ? undefined : { tickets, ...REFUSAL };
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
  const option = fromTypedOption(db, message.text, now);
  if (option !== undefined) return option;
  const refusal = typedRefusal(db, message.text, now);
  if (refusal !== undefined) return refusal;
  // "accept it as is" about one ticket is a release in his own words, limited to that ticket.
  if (oneTicket !== undefined && isReleaseWording(message.text)) return { tickets: [oneTicket], unasked: true };
  if (isBareAnswer(message.text)) {
    const ordered = oneTicket !== undefined && ORDERS_WORK.test(message.text.trim()) && !negatesOrDefers(message.text);
    return ordered && askedTickets(db, [oneTicket], now).length === 0 ? undefined : fromBareWords(db, message.text, now);
  }
  return shortRefusal(db, message.text, now);
}
