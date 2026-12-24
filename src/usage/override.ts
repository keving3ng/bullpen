import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { negatesOrDefers } from '../leon/kevin-words.js';
import { hasTapGrant, offerFor } from './override-offers.js';

/**
 * BULLPEN-77: Kevin may start one ticket despite the usage limits. Code decides from the turn, never from tool
 * input: the turn must be a message Kevin typed (not a button tap) that names the ticket, plainly says to go past the limit and carries no negation.
 */
const OVERRIDE_PHRASE = /\b(regardless|anyway|override|(despite|ignore|ignoring)\b[^.?!]{0,30}\b(usage|limits?|warning))\b/i;

export const OVERRIDE_REFUSAL =
  'usage override needs Kevin\'s own typed message in this turn, naming the ticket id and saying to start it despite the usage limit (for example "start BENCH-95 regardless of usage")';

export function namesTicket(text: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, 'i').test(text);
}

export function mayOverrideUsage(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return false;
  return namesTicket(origin.text, ticket) && OVERRIDE_PHRASE.test(origin.text) && !negatesOrDefers(origin.text);
}

/** BULLPEN-149: "those", "all of them": Kevin pointing back at the list Bullpen sent him. */
const REFERS_BACK = /\b(those|these|all of them|them all)\b/i;

function typedByKevin(origin: TurnOrigin): origin is Extract<TurnOrigin, { kind: 'kevin_telegram' }> {
  return origin.kind === 'kevin_telegram' && origin.tapped !== true && origin.voice !== true;
}

/**
 * BULLPEN-149 (BULLPEN_USAGE_OVERRIDE=on): mayOverrideUsage, plus two more of Kevin's own actions that name the ticket
 * without his typing its code: his tap on an offer's button for it (a grant recorded by code), or a typed "start those
 * ... despite the limit" while the ticket is on the newest offer sent before his message. Voice, negation and Leon's own turns never count.
 */
export function mayOverrideUsageFor(db: DatabaseSync, origin: TurnOrigin, ticket: string, now: Date): boolean {
  if (mayOverrideUsage(origin, ticket)) return true;
  if (origin.kind === 'kevin_telegram' && origin.tapped === true && origin.voice !== true) {
    // BULLPEN-456: an earlier offer's grant does not ride on a tap about another ticket.
    return (origin.answered === undefined || origin.answered.tickets.includes(ticket.toUpperCase())) && hasTapGrant(db, ticket, now);
  }
  if (!typedByKevin(origin)) return false;
  if (!REFERS_BACK.test(origin.text) || !OVERRIDE_PHRASE.test(origin.text) || negatesOrDefers(origin.text)) return false;
  // The offer must have been sent before this message arrived: one Leon makes later, even while the message queues, is not what Kevin saw.
  if (origin.receivedAfterEvent === undefined) return false;
  const offer = offerFor(db, now, origin.receivedAfterEvent);
  return offer !== undefined && offer.tickets.some((offered) => offered.toUpperCase() === ticket.toUpperCase());
}
