import type { DatabaseSync } from 'node:sqlite';
import { HOLD_TICKET_ID_SOURCE, holdUntilText, liftHold, placeHold, resolveHoldUntil } from './holds.js';
import { ScheduleError } from './scheduler/schedule.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's `/hold <TICKET>`, `/hold <TICKET> until HH:MM` and `/release <TICKET>` (BULLPEN-37). Exact
 * text only; the owner-command router sends any other `/hold...` or `/release...` the syntax reply.
 * HH:MM is local time in BULLPEN_TZ: the next time the clock reads it (today, else tomorrow).
 */

const HOLD_PATTERN = new RegExp(`^/hold (${HOLD_TICKET_ID_SOURCE})(?: until (\\d{2}:\\d{2}))?$`);
const RELEASE_PATTERN = new RegExp(`^/release (${HOLD_TICKET_ID_SOURCE})$`);
export const HOLD_SYNTAX_REPLY = 'Use exactly /hold <TICKET>, /hold <TICKET> until HH:MM or /release <TICKET>, for example /hold VIVI-73 until 23:00.';
/** `/hold` carries no reason, so the hold (and every refusal it causes) says this. */
export const HOLD_COMMAND_REASON = 'set with /hold';
const KEVIN_ACTOR = 'kevin';

export interface HoldClock {
  /** BULLPEN_TZ: the zone `until HH:MM` is read in. */
  tz: string;
  now: () => Date;
}

function holdTicket(db: DatabaseSync, redactor: Redactor, clock: HoldClock, ticket: string, untilText: string | undefined): string {
  const now = clock.now();
  const until = untilText === undefined ? undefined : resolveHoldUntil(untilText, now, clock.tz);
  const hold = placeHold(db, redactor, { ticket, reason: HOLD_COMMAND_REASON, actor: KEVIN_ACTOR, until, now });
  return `${ticket} is on hold ${holdUntilText(hold, clock.tz)}: nothing will dispatch it. Reply /release ${ticket} to lift it.`;
}

function releaseTicket(db: DatabaseSync, redactor: Redactor, clock: HoldClock, ticket: string): string {
  const released = liftHold(db, redactor, ticket, KEVIN_ACTOR, clock.now());
  if (released === undefined) return `${ticket} has no active hold. Nothing changed.`;
  return `${ticket} is released: it can be dispatched again.`;
}

/**
 * The reply to an exact hold command, or undefined when `text` is not one. A bad time (e.g. 25:00)
 * gets the syntax reply. Near misses are left to the router's syntax reply.
 */
export function handleHoldCommand(db: DatabaseSync, redactor: Redactor, text: string, clock: HoldClock): string | undefined {
  const release = RELEASE_PATTERN.exec(text);
  if (release !== null) return releaseTicket(db, redactor, clock, release[1] ?? '');
  const hold = HOLD_PATTERN.exec(text);
  if (hold === null) return undefined;
  const untilText = hold[2];
  try {
    return holdTicket(db, redactor, clock, hold[1] ?? '', untilText);
  } catch (error) {
    // Only a bad HH:MM (e.g. 25:00) throws ScheduleError here; anything else is a real failure.
    if (error instanceof ScheduleError) return HOLD_SYNTAX_REPLY;
    throw error;
  }
}

