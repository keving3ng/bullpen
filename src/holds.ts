import type { DatabaseSync } from 'node:sqlite';
import { localParts, nextLocalTime, parseTimeOfDay } from './scheduler/schedule.js';
import { appendEvent } from './store/events.js';
import { activeHold, deleteHold, upsertHold } from './store/holds.js';
import type { HoldActor, TicketHold } from './store/holds.js';
import type { Redactor } from './store/redact.js';

export const HOLD_TICKET_ID_SOURCE = '[A-Z][A-Z0-9]*-\\d+';
export const HOLD_TICKET_PATTERN = new RegExp(`^${HOLD_TICKET_ID_SOURCE}$`);
type HoldSetterName = 'Kevin' | 'Leon';
const HOLD_SETTER_NAMES: Record<HoldActor, HoldSetterName> = { kevin: 'Kevin', leon: 'Leon' };

export type HeldRefusal = `held by ${HoldSetterName}: ${string}`;
const HOLD_EVENT_KIND = 'hold';
const HOLD_RELEASED_EVENT_KIND = 'hold_released';
const UNTIL_RELEASED = null;

export interface PlaceHoldInput {
  ticket: string;
  reason: string;
  actor: HoldActor;
  until: Date | undefined;
  now: Date;
}

export function heldReason(hold: TicketHold): HeldRefusal {
  return `held by ${HOLD_SETTER_NAMES[hold.setBy]}: ${hold.reason}`;
}

export function refuseHeldTicket(db: DatabaseSync, ticket: string, now: Date): HeldRefusal | undefined {
  const hold = activeHold(db, ticket, now);
  return hold === undefined ? undefined : heldReason(hold);
}

export function resolveHoldUntil(text: string, now: Date, tz: string): Date {
  return nextLocalTime(parseTimeOfDay(text), now, tz);
}

export function placeHold(db: DatabaseSync, redactor: Redactor, input: PlaceHoldInput): TicketHold {
  const reason = redactor.redact(input.reason);
  const hold: TicketHold = {
    ticket: input.ticket,
    reason,
    setBy: input.actor,
    setAt: input.now.toISOString(),
    untilIso: input.until?.toISOString(),
  };
  upsertHold(db, hold);
  appendEvent(db, redactor, {
    actor: input.actor,
    kind: HOLD_EVENT_KIND,
    ticket: input.ticket,
    payload: { ticket: input.ticket, reason, until: hold.untilIso ?? UNTIL_RELEASED },
  });
  return hold;
}

export function liftHold(db: DatabaseSync, redactor: Redactor, ticket: string, actor: HoldActor, now: Date): TicketHold | undefined {
  const released = deleteHold(db, ticket, now);
  if (released === undefined) return undefined;
  appendEvent(db, redactor, {
    actor,
    kind: HOLD_RELEASED_EVENT_KIND,
    ticket,
    payload: { ticket, reason: released.reason, until: released.untilIso ?? UNTIL_RELEASED },
  });
  return released;
}

export function currentHoldId(db: DatabaseSync, ticket: string): number | undefined {
  const row = db.prepare('SELECT MAX(id) AS id FROM events WHERE kind = ? AND ticket = ?').get(HOLD_EVENT_KIND, ticket);
  return typeof row?.['id'] === 'number' ? row['id'] : undefined;
}

export function holdReasonSinceLastDispatch(db: DatabaseSync, ticket: string): string | undefined {
  const row = db
    .prepare(
      "SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE kind = ? AND ticket = ? "
      + "AND id > (SELECT COALESCE(MAX(id), 0) FROM events WHERE kind = 'dispatch' AND ticket = ?) ORDER BY id DESC LIMIT 1",
    )
    .get(HOLD_EVENT_KIND, ticket, ticket);
  const reason = row?.['reason'];
  return typeof reason === 'string' ? reason : undefined;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

export function holdUntilText(hold: TicketHold, tz: string): string {
  if (hold.untilIso === undefined) return 'until released';
  const parts = localParts(new Date(hold.untilIso), tz);
  const weekday = `${parts.weekday.charAt(0).toUpperCase()}${parts.weekday.slice(1)}`;
  return `until ${weekday} ${twoDigits(parts.hour)}:${twoDigits(parts.minute)}`;
}
