import type { DatabaseSync } from 'node:sqlite';
import { localParts, nextLocalTime, parseTimeOfDay } from './scheduler/schedule.js';
import { appendEvent } from './store/events.js';
import { activeHold, deleteHold, upsertHold } from './store/holds.js';
import type { HoldActor, TicketHold } from './store/holds.js';
import type { Redactor } from './store/redact.js';

/**
 * Hold policy (BULLPEN-37): who sets and releases holds is decided by the callers (Kevin's owner
 * commands, Leon's tools only in Kevin's turn); this module records them, logs them, and words the
 * refusal every dispatch path uses for a held ticket.
 */

/** A Workbench ticket id as Kevin types it, e.g. VIVI-73 (regex source, unanchored). */
export const HOLD_TICKET_ID_SOURCE = '[A-Z][A-Z0-9]*-\\d+';
export const HOLD_TICKET_PATTERN = new RegExp(`^${HOLD_TICKET_ID_SOURCE}$`);
type HoldSetterName = 'Kevin' | 'Leon';
const HOLD_SETTER_NAMES: Record<HoldActor, HoldSetterName> = { kevin: 'Kevin', leon: 'Leon' };

/** A dispatch refusal for a held ticket; also a dispatch-guard refusal reason. */
export type HeldRefusal = `held by ${HoldSetterName}: ${string}`;
const HOLD_EVENT_KIND = 'hold';
const HOLD_RELEASED_EVENT_KIND = 'hold_released';
/** Payload `until` when the hold lasts until it is released. */
const UNTIL_RELEASED = null;

export interface PlaceHoldInput {
  ticket: string;
  reason: string;
  actor: HoldActor;
  /** When the hold ends; undefined: until released. */
  until: Date | undefined;
  now: Date;
}

/** The dispatch refusal for a held ticket, naming who set it: `held by Kevin: <reason>` or `held by Leon: <reason>`. */
export function heldReason(hold: TicketHold): HeldRefusal {
  return `held by ${HOLD_SETTER_NAMES[hold.setBy]}: ${hold.reason}`;
}

/** The refusal reason when `ticket` is held at `now`, or undefined. Expired holds are ignored. */
export function refuseHeldTicket(db: DatabaseSync, ticket: string, now: Date): HeldRefusal | undefined {
  const hold = activeHold(db, ticket, now);
  return hold === undefined ? undefined : heldReason(hold);
}

/** `HH:MM` in `tz` to the next instant the clock reads it (today if still ahead, else tomorrow). Throws on bad text. */
export function resolveHoldUntil(text: string, now: Date, tz: string): Date {
  return nextLocalTime(parseTimeOfDay(text), now, tz);
}

/** Records (or replaces) the hold and logs a `hold` event by `actor`. The reason is stored redacted. */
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

/**
 * Removes the ticket's hold. Returns the hold that was in force, and logs `hold_released` by `actor`
 * only then; an expired or missing hold is removed silently and gives undefined.
 */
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

/**
 * The reason of the latest hold placed on `ticket` since its last `dispatch` event (from the event log,
 * so released and expired holds count), or undefined. Once the ticket is dispatched again the hold is
 * old news, so it is reported once per hold.
 */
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

/** "until Thu 07:00" in `tz`, or "until released". */
export function holdUntilText(hold: TicketHold, tz: string): string {
  if (hold.untilIso === undefined) return 'until released';
  const parts = localParts(new Date(hold.untilIso), tz);
  const weekday = `${parts.weekday.charAt(0).toUpperCase()}${parts.weekday.slice(1)}`;
  return `until ${weekday} ${twoDigits(parts.hour)}:${twoDigits(parts.minute)}`;
}
