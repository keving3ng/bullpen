import { answeredOf, asksOrQuotes, negatesOrDefers, ticketIds } from './kevin-words.js';
import type { TurnOrigin } from './turn-context.js';

export type UnaskedAction = 'start' | 'queue' | 'release';

const STARTS = String.raw`start|run|dispatch|begin|kick off|pick up|work|go ahead`;
const WORDING: Record<UnaskedAction, RegExp> = {
  start: new RegExp(String.raw`\b(?:${STARTS})\b`, 'i'),
  queue: new RegExp(String.raw`\b(?:queue|add|approve|${STARTS})\b`, 'i'),
  release: new RegExp(String.raw`\b(?:release|lift|unblock|accept|${STARTS})\b`, 'i'),
};

export function typedSays(text: string, action: UnaskedAction, ticket: string): boolean {
  if (asksOrQuotes(text) || negatesOrDefers(text)) return false;
  return ticketIds(text).has(ticket.toUpperCase()) && WORDING[action].test(text);
}

export function unaskedTurnSays(origin: TurnOrigin, action: UnaskedAction, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram') return false;
  return answeredOf(origin) !== undefined || typedSays(origin.text, action, ticket);
}
