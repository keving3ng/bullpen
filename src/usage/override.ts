import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { asksOrQuotes, negatesOrDefers } from '../leon/kevin-words.js';
import { hasTapGrant, offerFor } from './override-offers.js';

const OVERRIDE_PHRASE = /\b(regardless|anyway|override|(despite|ignore|ignoring)\b[^.?!]{0,30}\b(usage|limits?|warning))\b/i;

export const OVERRIDE_REFUSAL =
  'usage override needs Kevin\'s own typed message in this turn, naming the ticket id and saying to start it despite the usage limit (for example "start BENCH-95 regardless of usage")';

export function namesTicket(text: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, 'i').test(text);
}

function saysToOverride(text: string): boolean {
  return OVERRIDE_PHRASE.test(text) && !negatesOrDefers(text) && !asksOrQuotes(text);
}

export function mayOverrideUsage(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return false;
  return namesTicket(origin.text, ticket) && saysToOverride(origin.text);
}

const REFERS_BACK = /\b(those|these|all of them|them all)\b/i;

function typedByKevin(origin: TurnOrigin): origin is Extract<TurnOrigin, { kind: 'kevin_telegram' }> {
  return origin.kind === 'kevin_telegram' && origin.tapped !== true && origin.voice !== true;
}

export function mayOverrideUsageFor(db: DatabaseSync, origin: TurnOrigin, ticket: string, now: Date): boolean {
  if (mayOverrideUsage(origin, ticket)) return true;
  if (origin.kind === 'kevin_telegram' && origin.tapped === true && origin.voice !== true) {
    return origin.answered?.tickets.includes(ticket.toUpperCase()) === true && hasTapGrant(db, ticket, now);
  }
  if (!typedByKevin(origin)) return false;
  if (!REFERS_BACK.test(origin.text) || !saysToOverride(origin.text)) return false;
  if (origin.receivedAfterEvent === undefined) return false;
  const offer = offerFor(db, now, origin.receivedAfterEvent);
  return offer !== undefined && offer.tickets.some((offered) => offered.toUpperCase() === ticket.toUpperCase());
}
