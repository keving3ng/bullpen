import { answeredOf, asksOrQuotes, idsAsTokens, isReleaseYes, isStartInstruction, negatesOrDefers, ticketIds, withHyphens } from './kevin-words.js';
import type { TurnOrigin } from './turn-context.js';

export type UnaskedAction = 'start' | 'queue' | 'release' | 'rehold';

const LEAD = String.raw`(?:(?:yes|yep|yeah|ok|okay|sure) )?(?:please )?(?:go ahead and )?`;
const NOW = String.raw`(?: (?:now|right now|immediately|today))?(?: please)?`;
const AND = String.raw`(?: (?:and |& )?)`;
const IDS = `#ticket(?:${AND}#ticket)*`;
const TO_QUEUE = String.raw` (?:to|for|in|on) (?:the )?queue`;
const QUEUE_INSTRUCTION = new RegExp(`^${LEAD}(?:(?:queue(?: up)?|approve) ${IDS}(?:${TO_QUEUE})?|(?:add|put) ${IDS}${TO_QUEUE})${NOW}$`);
const RELEASE_INSTRUCTION = new RegExp(
  `^${LEAD}(?:(?:release|unblock|unhold|un hold|resume) ${IDS}|(?:release|lift|remove) (?:the )?hold (?:on|from) ${IDS}|take ${IDS} off (?:of )?hold)${NOW}$`,
);

const NOT_HOLDING = /\b(?:no longer|no more|off hold|going|moving|running)\b/i;

function reholdInstruction(ticket: string): RegExp {
  return new RegExp(String.raw`^(?:please )?(?:(?:hold|pause) ${ticket}|keep ${ticket} (?:on hold|held|paused))(?![\w-])`, 'i');
}

function instructs(text: string, action: UnaskedAction, ticket: string): boolean {
  if (action === 'rehold') return !NOT_HOLDING.test(text) && reholdInstruction(ticket).test(text.trim());
  if (negatesOrDefers(text)) return false;
  if (action !== 'release' && isStartInstruction(text, ticket)) return true;
  if (action === 'queue') return QUEUE_INSTRUCTION.test(idsAsTokens(text));
  return action === 'release' && RELEASE_INSTRUCTION.test(idsAsTokens(text));
}

function typedSays(text: string, action: UnaskedAction, ticket: string): boolean {
  if (asksOrQuotes(text) || !ticketIds(text).has(ticket.toUpperCase())) return false;
  return instructs(text, action, ticket);
}

export interface UnaskedWord {
  action: UnaskedAction;
  ticket: string;
  prefixes: readonly string[];
}

export function unaskedTurnSays(origin: TurnOrigin, word: UnaskedWord): boolean {
  if (origin.kind !== 'kevin_telegram') return false;
  const answered = answeredOf(origin);
  const text = withHyphens(origin.text, word.prefixes);
  if (answered !== undefined && (answered.unasked !== true || word.action === 'queue' || isReleaseYes(text, text, word.ticket))) return true;
  return typedSays(text, word.action, word.ticket);
}
