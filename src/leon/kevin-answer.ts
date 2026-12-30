import type { DatabaseSync } from 'node:sqlite';
import { askOptions, askOptionText, askRecommendedOption, askStartOffer, askTappedTickets } from '../messaging/ask-buttons.js';
import { ADD_TO_QUEUE_OPTION, NOT_NOW_OPTION, OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import { offerTapTickets } from '../usage/override-offers.js';
import { isBareAnswer, isBareYes, isReleaseWording, isStartInstruction, negatesOrDefers } from './kevin-words.js';
import { answerFromTap, answerFromTyped, asksSinceKevinSpoke, closingStatus, isHoldOption, latestAskIds, openTicketAsks, resolvingOptions, storedTicketAsk, typedTicketAsk, yesLeavesChoiceOpen } from './ticket-decisions.js';
import type { TicketAnswer } from './ticket-decisions.js';
import type { AnsweredQuestion } from './turn-context.js';
import { isOldTap, wordAskOf } from './word-reply.js';
import type { WordAction, WordAsk } from './word-reply.js';

const LEADING_YES = /^yes[\s,:]+/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const SAYS_NO = /^(?:no|nope|nah)\b/i;
const NO_LEAD = /^(?:no|nope|nah)\s*[,.;!]\s*/i;
const NO_THEN_ORDER = /^(?:no|nope|nah)\s*[,.;!]\s*(?:please\s+)?(?:start|run|queue|go ahead|release|ship|build|do(?!\s+(?:not|nothing)\b))\b/i;
const NO_THEN_EMPTY_ORDER = /^(?:no|nope|nah)\s*[,.;!]\s*(?:please\s+)?(?:go ahead|(?:do|ship)\s+(?:it|this|that))(?:[\s,]+(?:now|today|please))*[.!\s]*$/i;
const REFUSAL: Pick<AnsweredQuestion, 'declined' | 'no'> = { declined: true, no: true };
const ORDERS_WORK = /^(?:(?:yes|yep|yeah|ok|okay|please)[\s,]+)*(?:do|go with|ship)\s+[A-Z][A-Z0-9]*-\d+(?:\s+(?:now|please))*[.!\s]*$/i;
const SHORT_REPLY_WORDS = 4;

function ticketIds(text: string): string[] {
  return [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
}

function optionWords(text: string): string {
  return text.replace(TICKET_ID, ' ').toLowerCase().replace(/[\s:,.!]+/g, ' ').trim();
}

function chosen(option: string | undefined): Pick<AnsweredQuestion, 'option' | 'declined' | 'no'> {
  if (option === undefined) return {};
  return isHoldOption(option) || SAYS_NO.test(optionWords(option)) ? { option, ...REFUSAL } : { option };
}

function fromAnswer(answer: TicketAnswer): AnsweredQuestion {
  const tickets = [answer.ask.ticket.toUpperCase()];
  const askEventId = answer.ask.eventId;
  return answer.closes === undefined ? { tickets, askEventId, ...chosen(answer.answer) } : { tickets, askEventId, option: answer.answer, closes: answer.closes };
}

function offerOf(db: DatabaseSync, eventId: number, option: string | undefined): Pick<AnsweredQuestion, 'offer'> {
  const offer = option === undefined ? undefined : askStartOffer(db, { eventId, optionIndex: askOptions(db, eventId).indexOf(option) });
  return offer === undefined ? {} : { offer };
}

function fromOption(db: DatabaseSync, eventId: number, option: string | undefined, stored: TicketAnswer | undefined, typedIds: string[] = []): AnsweredQuestion {
  const tickets = typedIds.length > 0 ? typedIds : askTappedTickets(db, { eventId });
  const [named, more] = option === undefined ? [] : ticketIds(option);
  const sole = tickets.length === 1 ? tickets[0] : undefined;
  const about = named !== undefined && more === undefined && tickets.includes(named) ? named : sole;
  const only = storedTicketAsk(db, eventId) === undefined ? about : undefined;
  const closes = stored?.closes ?? (only === undefined || option === undefined ? undefined : closingStatus(option.replace(LEADING_YES, ''), only));
  if (closes !== undefined && option !== undefined) return { tickets, option, closes };
  return { tickets, askEventId: eventId, ...chosen(option), ...offerOf(db, eventId, option) };
}

const CLOSES_BY_WORD: Partial<Record<WordAction, 'done' | 'cancelled'>> = { close_done: 'done', close_cancelled: 'cancelled' };

function fromWordAsk(asked: WordAsk, optionIndex: number, option: string | undefined): AnsweredQuestion | undefined {
  const base = { tickets: [...asked.tickets], askEventId: asked.eventId, ...(option === undefined ? {} : { option }) };
  if (optionIndex !== 0) return { ...base, ...REFUSAL };
  if (asked.kind === 'start_offer') return undefined;
  const closes = CLOSES_BY_WORD[asked.word.action];
  return { ...base, word: asked.word, ...(closes === undefined ? {} : { closes }) };
}

function fromTap(db: DatabaseSync, tap: { eventId: number; optionIndex: number }, now: Date, messageId: number | undefined): AnsweredQuestion {
  const answered = fromAnyTap(db, tap, now);
  return isOldTap(db, tap.eventId, now, messageId) ? { ...answered, old: true } : answered;
}

function fromAnyTap(db: DatabaseSync, tap: { eventId: number; optionIndex: number }, now: Date): AnsweredQuestion {
  const wordAsk = wordAskOf(db, tap.eventId);
  const confirmed = wordAsk === undefined ? undefined : fromWordAsk(wordAsk, tap.optionIndex, askOptionText(db, tap));
  if (confirmed !== undefined) return confirmed;
  const option = askOptionText(db, tap);
  const granted = offerTapTickets(db, tap);
  if (granted !== undefined) return { tickets: granted.map((id) => id.toUpperCase()), grant: true, ...chosen(option) };
  return fromOption(db, tap.eventId, option, answerFromTap(db, tap.eventId, tap.optionIndex, now));
}

function fromTypedOption(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  const typed = optionWords(text);
  const matches = latestAskIds(db).flatMap((eventId) => askOptions(db, eventId).filter((option) => optionWords(option) === typed).map((option) => ({ eventId, option })));
  const named = ticketIds(text);
  const about = matches.filter((match) => {
    const offered = ticketIds(match.option);
    const sameIds = named.length === 0 || offered.length === 0 || (offered.length === named.length && offered.every((id) => named.includes(id)));
    return sameIds && named.every((id) => askTappedTickets(db, { eventId: match.eventId }).includes(id));
  });
  const [match, other] = about;
  if (match === undefined) {
    if (typed === optionWords(NOT_NOW_OPTION)) return { tickets: named.length > 0 ? named : askedTickets(db, [], now), ...REFUSAL };
    const stale = named.length === 0 && OUTSIDE_START_OPTIONS.some((option) => optionWords(option) === typed);
    return stale ? { tickets: [], ...REFUSAL } : undefined;
  }
  if (other === undefined) return fromOption(db, match.eventId, match.option, undefined, named);
  return SAYS_NO.test(optionWords(match.option)) || isHoldOption(match.option) ? { tickets: askedTickets(db, named, now), ...REFUSAL } : { tickets: [], declined: true };
}

function yesToRecommendation(db: DatabaseSync, named: string[]): AnsweredQuestion | undefined {
  const [eventId, other] = latestAskIds(db);
  if (eventId === undefined || other !== undefined || storedTicketAsk(db, eventId) !== undefined) return undefined;
  const tickets = askTappedTickets(db, { eventId });
  const recommended = askRecommendedOption(db, eventId);
  if (recommended !== ADD_TO_QUEUE_OPTION || tickets.length === 0 || !named.every((id) => tickets.includes(id))) return undefined;
  return { tickets: named.length > 0 ? named : tickets, askEventId: eventId, option: recommended, ...offerOf(db, eventId, recommended) };
}

function askedTickets(db: DatabaseSync, named: string[], now: Date): string[] {
  const latest = latestAskIds(db).flatMap((eventId) => askTappedTickets(db, { eventId }));
  if (named.length === 0) return [...new Set([...latest, ...asksSinceKevinSpoke(db, now).map((ask) => ask.ticket.toUpperCase())])];
  const open = [...latest, ...openTicketAsks(db, now).map((ask) => ask.ticket.toUpperCase())];
  return named.some((id) => open.includes(id)) ? named : [];
}

function fromBareWords(db: DatabaseSync, text: string, now: Date): AnsweredQuestion {
  const named = ticketIds(text);
  const yes = isBareYes(text);
  const recommended = yes ? yesToRecommendation(db, named) : undefined;
  if (recommended !== undefined) return recommended;
  const asked = askedTickets(db, named, now);
  const unpicked: Pick<AnsweredQuestion, 'declined' | 'no'> = !yes && (negatesOrDefers(text) || SAYS_NO.test(text.trim()) || text.includes('👎')) ? REFUSAL : { declined: true };
  if (asked.length > 0) return { tickets: asked, ...unpicked };
  return { tickets: named, ...(yes ? { unasked: true } : unpicked) };
}

function shortRefusal(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  const short = ticketIds(text).length === 0 && text.trim().split(/\s+/).length <= SHORT_REPLY_WORDS;
  const orders = NO_THEN_ORDER.test(text.trim()) && !NO_THEN_EMPTY_ORDER.test(text.trim()) && !negatesOrDefers(text.trim().replace(NO_LEAD, ''));
  if (!short || orders || !(negatesOrDefers(text) || SAYS_NO.test(text.trim()))) return undefined;
  const asked = askedTickets(db, [], now);
  return asked.length === 0 ? undefined : { tickets: asked, ...REFUSAL };
}

type OpenChoice = Parameters<typeof yesLeavesChoiceOpen>[0];

function latestChoice(db: DatabaseSync, eventId: number): OpenChoice {
  const options = askOptions(db, eventId);
  return { ticket: '', options, resolving: resolvingOptions(options, ''), closing: {}, recommended: undefined };
}

function looseAsksAbout(db: DatabaseSync, named: string[]): OpenChoice[] {
  const latest = latestAskIds(db);
  const about = named.length === 0
    ? latest.slice(0, latest.length === 1 ? 1 : 0)
    : latest.filter((eventId) => storedTicketAsk(db, eventId) === undefined && named.every((id) => askTappedTickets(db, { eventId }).includes(id)));
  return about.filter((eventId) => askRecommendedOption(db, eventId) === undefined).map((eventId) => latestChoice(db, eventId));
}

function unclearChoice(db: DatabaseSync, text: string, now: Date): readonly string[] | undefined {
  const named = ticketIds(text);
  const asked = typedTicketAsk(db, text, now);
  const stored = asked === undefined ? [] : [asked];
  const loose = named.length === 0 && asked !== undefined ? [] : looseAsksAbout(db, named);
  return [...stored, ...loose].find((choice) => yesLeavesChoiceOpen(choice, text))?.options;
}

export function whichOptionNote(db: DatabaseSync, text: string, now: Date): string | undefined {
  const options = unclearChoice(db, text, now);
  if (options === undefined) return undefined;
  const choices = options.map((option) => `"${option}"`).join(', ');
  return `Bullpen (code, on Kevin's answer): his yes does not say which choice he means (${choices}). Nothing was recorded and the question stays open. Ask him which one.`;
}

function unpickedChoice(db: DatabaseSync, text: string, now: Date): AnsweredQuestion | undefined {
  if (unclearChoice(db, text, now) === undefined) return undefined;
  const named = ticketIds(text);
  return { tickets: named.length > 0 ? named : askedTickets(db, [], now), declined: true };
}

export function kevinAnswer(db: DatabaseSync, message: { text: string; messageId?: number; askTap?: { eventId: number; optionIndex: number } }, now: Date): AnsweredQuestion | undefined {
  if (message.askTap !== undefined) return fromTap(db, message.askTap, now, message.messageId);
  const typed = answerFromTyped(db, message.text, now);
  if (typed !== undefined) return fromAnswer(typed);
  const [ticket, another] = ticketIds(message.text);
  const oneTicket = another === undefined ? ticket : undefined;
  if (oneTicket !== undefined && isStartInstruction(message.text, oneTicket)) return undefined;
  const option = fromTypedOption(db, message.text, now);
  if (option !== undefined) return option;
  const unpicked = unpickedChoice(db, message.text, now);
  if (unpicked !== undefined) return unpicked;
  if (oneTicket !== undefined && isReleaseWording(message.text)) return { tickets: [oneTicket], unasked: true };
  if (isBareAnswer(message.text)) {
    const ordered = oneTicket !== undefined && ORDERS_WORK.test(message.text.trim()) && !negatesOrDefers(message.text);
    return ordered && askedTickets(db, [oneTicket], now).length === 0 ? undefined : fromBareWords(db, message.text, now);
  }
  return shortRefusal(db, message.text, now);
}
