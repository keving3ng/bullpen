import { isTypedByKevin } from '../leon/turn-context.js';
import type { TurnOrigin } from '../leon/turn-context.js';

/**
 * BULLPEN-77: Kevin may start one ticket despite the usage limits. Code decides from the turn, never from tool
 * input: the turn must be a message Kevin typed (not a button tap) that names the ticket, plainly says to go past the limit and carries no negation.
 */
const OVERRIDE_PHRASE = /\b(regardless|anyway|override|(despite|ignore|ignoring)\b[^.?!]{0,30}\b(usage|limits?|warning))\b/i;
const NEGATION = /\b(don['’]?t|do not|never|not|no)\b/i;

export const OVERRIDE_REFUSAL =
  'usage override needs Kevin\'s own typed message in this turn, naming the ticket id and saying to start it despite the usage limit (for example "start BENCH-95 regardless of usage")';

function namesTicket(text: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, 'i').test(text);
}

export function mayOverrideUsage(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || !isTypedByKevin(origin)) return false;
  return namesTicket(origin.text, ticket) && OVERRIDE_PHRASE.test(origin.text) && !NEGATION.test(origin.text);
}
