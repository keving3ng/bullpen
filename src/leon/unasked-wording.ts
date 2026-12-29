import { answeredOf, asksOrQuotes, idsAsTokens, isStartInstruction, negatesOrDefers, ticketIds, withHyphens } from './kevin-words.js';
import type { TurnOrigin } from './turn-context.js';

export type UnaskedAction = 'start' | 'queue' | 'release' | 'rehold';

const LEAD = String.raw`(?:(?:yes|yep|yeah|ok|okay|sure) )?(?:please )?(?:go ahead and )?`;
const NOW = String.raw`(?: (?:now|right now|immediately|today))?(?: please)?`;
const IDS = String.raw`#ticket(?: (?:and )?#ticket)*`;
const QUEUE_INSTRUCTION = new RegExp(`^${LEAD}(?:queue(?: up)?|approve|add|put) ${IDS}(?: (?:to|for|in|on) the queue)?${NOW}$`);
const RELEASE_INSTRUCTION = new RegExp(
  `^${LEAD}(?:(?:release|lift|unblock|unhold|resume|remove)(?: the hold on)? #ticket|take #ticket off hold)${NOW}$`,
);
const HOLD_WORD = /\b(?:hold|pause|wait)\b/i;

function instructs(text: string, action: UnaskedAction, ticket: string): boolean {
  if (action === 'rehold') return HOLD_WORD.test(text);
  if (negatesOrDefers(text)) return false;
  if (isStartInstruction(text, ticket)) return true;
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
  return answeredOf(origin) !== undefined || typedSays(withHyphens(origin.text, word.prefixes), word.action, word.ticket);
}
