import type { DatabaseSync } from 'node:sqlite';
import { parseAskTap } from '../messaging/ask-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const OVERRIDE_BUTTON_LABEL = 'Start despite limit';
export const OVERRIDE_DECLINE_LABEL = 'Not now';
const GRANT_OPTION_INDEX = 0;
const GRANT_COMMAND = 'usage_override_grant';
const MS_PER_MINUTE = 60_000;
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

export function offerFor(db: DatabaseSync, now: Date, lastEventId: number): { askEventId: number; tickets: string[] } | undefined {
  const since = new Date(now.getTime() - OVERRIDE_OFFER_TTL_MINUTES * MS_PER_MINUTE).toISOString();
  const rows = db.prepare("SELECT id, payload FROM events WHERE kind = 'ask' AND actor = 'leon' AND ts >= ? AND id <= ? AND json_type(payload, '$.overrideTickets') = 'array' ORDER BY id DESC LIMIT 1").all(since, lastEventId);
  const row = rows[0];
  if (row === undefined) return undefined;
  const tickets = ticketsIn(parseJson(row['payload']));
  return tickets === undefined ? undefined : { askEventId: Number(row['id']), tickets };
}

export function offerTapTickets(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string[] | undefined {
  if (tap.optionIndex !== GRANT_OPTION_INDEX) return undefined;
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(tap.eventId);
  return row === undefined ? undefined : ticketsIn(parseJson(row['payload']));
}

export function grantOverrideOnTap(db: DatabaseSync, redactor: Redactor, data: string): boolean {
  const tap = parseAskTap(data);
  const tickets = tap === undefined ? undefined : offerTapTickets(db, tap);
  if (tap === undefined || tickets === undefined) return false;
  appendEvent(db, redactor, { actor: 'kevin', kind: 'answer', payload: { command: GRANT_COMMAND, askEventId: tap.eventId, tickets } });
  return true;
}

export function hasTapGrant(db: DatabaseSync, ticket: string, now: Date): boolean {
  const since = new Date(now.getTime() - OVERRIDE_OFFER_TTL_MINUTES * MS_PER_MINUTE).toISOString();
  const row = db
    .prepare("SELECT 1 AS hit FROM events, json_each(events.payload, '$.tickets') AS granted WHERE events.kind = 'answer' AND events.actor = 'kevin' AND json_extract(events.payload, '$.command') = ? AND events.ts >= ? AND upper(granted.value) = upper(?) AND EXISTS (SELECT 1 FROM events AS offer WHERE offer.id = json_extract(events.payload, '$.askEventId') AND offer.kind = 'ask' AND offer.ts >= ?) LIMIT 1")
    .get(GRANT_COMMAND, since, ticket, since);
  return row !== undefined;
}
