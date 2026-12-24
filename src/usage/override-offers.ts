import type { DatabaseSync } from 'node:sqlite';
import { parseAskTap } from '../messaging/ask-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN-149 (BULLPEN_USAGE_OVERRIDE=on): usage-limit overrides Kevin gives without typing ticket codes.
 *
 * An offer is an `ask` event that code wrote with `overrideTickets`: the exact ids Leon proposed to start past the
 * limit. Two things make an offer authorize an override, and both are Kevin's own action:
 *  - a tap on the offer's first button (the Telegram callback, handled in code: grantOverrideOnTap), which records a
 *    grant for those ids; or
 *  - a message he typed that says "those" or "all of them" and plainly says to go past the limit, which counts as
 *    naming the ids of the newest offer (offerFor).
 * Leon's tool input never creates a grant, and an offer's ids are the ones code printed in the message Kevin saw.
 */

export const OVERRIDE_BUTTON_LABEL = 'Start despite limit';
export const OVERRIDE_DECLINE_LABEL = 'Not now';
/** The button that grants: option index 0 of an offer. */
const GRANT_OPTION_INDEX = 0;
const GRANT_COMMAND = 'usage_override_grant';
const MS_PER_MINUTE = 60_000;
/** A tap or a "those" stays good this long: long enough to answer, short enough not to be a standing override. */
export const OVERRIDE_OFFER_TTL_MINUTES = 30;

function ticketsIn(payload: unknown): string[] | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const tickets = (payload as Record<string, unknown>)['overrideTickets'];
  if (!Array.isArray(tickets) || tickets.length === 0 || !tickets.every((ticket) => typeof ticket === 'string')) return undefined;
  return tickets as string[];
}

function parseJson(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return undefined;
  }
}

/** The ids of the newest offer sent within the TTL whose event id is at most `lastEventId` (the newest event when Kevin's message arrived), or undefined. Read from Bullpen's own record. */
export function offerFor(db: DatabaseSync, now: Date, lastEventId: number): { askEventId: number; tickets: string[] } | undefined {
  const since = new Date(now.getTime() - OVERRIDE_OFFER_TTL_MINUTES * MS_PER_MINUTE).toISOString();
  const rows = db.prepare("SELECT id, payload FROM events WHERE kind = 'ask' AND actor = 'leon' AND ts >= ? AND id <= ? AND json_type(payload, '$.overrideTickets') = 'array' ORDER BY id DESC LIMIT 1").all(since, lastEventId);
  const row = rows[0];
  if (row === undefined) return undefined;
  const tickets = ticketsIn(parseJson(row['payload']));
  return tickets === undefined ? undefined : { askEventId: Number(row['id']), tickets };
}

/** The ids an offer's first button grants; undefined for any other button or any other ask. */
export function offerTapTickets(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string[] | undefined {
  if (tap.optionIndex !== GRANT_OPTION_INDEX) return undefined;
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(tap.eventId);
  return row === undefined ? undefined : ticketsIn(parseJson(row['payload']));
}

/** Records Kevin's tap on an offer's first button as a grant for the offer's ids. Anything else (another button, another ask): nothing. */
export function grantOverrideOnTap(db: DatabaseSync, redactor: Redactor, data: string): boolean {
  const tap = parseAskTap(data);
  const tickets = tap === undefined ? undefined : offerTapTickets(db, tap);
  if (tap === undefined || tickets === undefined) return false;
  appendEvent(db, redactor, { actor: 'kevin', kind: 'answer', payload: { command: GRANT_COMMAND, askEventId: tap.eventId, tickets } });
  return true;
}

/** True when a tap granted this ticket within the TTL. */
export function hasTapGrant(db: DatabaseSync, ticket: string, now: Date): boolean {
  const since = new Date(now.getTime() - OVERRIDE_OFFER_TTL_MINUTES * MS_PER_MINUTE).toISOString();
  const row = db
    .prepare("SELECT 1 AS hit FROM events, json_each(events.payload, '$.tickets') AS granted WHERE events.kind = 'answer' AND events.actor = 'kevin' AND json_extract(events.payload, '$.command') = ? AND events.ts >= ? AND upper(granted.value) = upper(?) LIMIT 1")
    .get(GRANT_COMMAND, since, ticket);
  return row !== undefined;
}
