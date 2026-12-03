import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from './clients/workbench.js';
import type { WorkbenchClient } from './clients/workbench.js';
import { HOLD_TICKET_ID_SOURCE, holdUntilText, liftHold, placeHold, resolveHoldUntil } from './holds.js';
import { ScheduleError } from './scheduler/schedule.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's `/hold <TICKET>`, `/hold <TICKET> until HH:MM` and `/release <TICKET>` (BULLPEN-37). Exact
 * text only; the owner-command router sends any other `/hold...` or `/release...` the syntax reply.
 * HH:MM is local time in BULLPEN_TZ: the next time the clock reads it (today, else tomorrow).
 * `/hold` asks Workbench whether the ticket exists: a missing ticket is not held; when Workbench
 * cannot answer, the ticket is held anyway and the reply says it was not verified.
 */

const HOLD_PATTERN = new RegExp(`^/hold (${HOLD_TICKET_ID_SOURCE})(?: until (\\d{2}:\\d{2}))?$`);
const RELEASE_PATTERN = new RegExp(`^/release (${HOLD_TICKET_ID_SOURCE})$`);
export const HOLD_SYNTAX_REPLY = 'Use exactly /hold <TICKET>, /hold <TICKET> until HH:MM or /release <TICKET>, for example /hold VIVI-73 until 23:00.';
/** `/hold` carries no reason, so the hold (and every refusal it causes) says this. */
export const HOLD_COMMAND_REASON = 'set with /hold';
const KEVIN_ACTOR = 'kevin';
const NOT_FOUND_STATUS = 404;

/** Whether Workbench has the ticket: `unknown` when it could not be asked or gave another error. */
export type TicketLookup = 'exists' | 'missing' | 'unknown';

export interface HoldCommandDeps {
  /** BULLPEN_TZ: the zone `until HH:MM` is read in. */
  tz: string;
  now: () => Date;
  lookupTicket: (id: string) => Promise<TicketLookup>;
}

/** A TicketLookup over Workbench's getTicket: 404 is `missing`, any other failure `unknown`. */
export function workbenchTicketLookup(workbench: Pick<WorkbenchClient, 'getTicket'>): (id: string) => Promise<TicketLookup> {
  return async (id) => {
    try {
      await workbench.getTicket(id);
      return 'exists';
    } catch (error) {
      if (error instanceof WorkbenchError && error.status === NOT_FOUND_STATUS) return 'missing';
      return 'unknown';
    }
  };
}

function holdReply(ticket: string, untilText: string, lookup: TicketLookup): string {
  const reply = `${ticket} is on hold ${untilText}: nothing will dispatch it. Reply /release ${ticket} to lift it.`;
  if (lookup === 'unknown') return `${reply} Couldn't verify ${ticket} exists (Workbench did not answer).`;
  return reply;
}

async function holdTicket(db: DatabaseSync, redactor: Redactor, deps: HoldCommandDeps, ticket: string, untilText: string | undefined): Promise<string> {
  const now = deps.now();
  // Resolved first, so a bad time (ScheduleError) is answered before Workbench is asked.
  const until = untilText === undefined ? undefined : resolveHoldUntil(untilText, now, deps.tz);
  const lookup = await deps.lookupTicket(ticket);
  if (lookup === 'missing') return `No such ticket ${ticket}. Nothing was held.`;
  const hold = placeHold(db, redactor, { ticket, reason: HOLD_COMMAND_REASON, actor: KEVIN_ACTOR, until, now });
  return holdReply(ticket, holdUntilText(hold, deps.tz), lookup);
}

function releaseTicket(db: DatabaseSync, redactor: Redactor, deps: HoldCommandDeps, ticket: string): string {
  const released = liftHold(db, redactor, ticket, KEVIN_ACTOR, deps.now());
  if (released === undefined) return `${ticket} has no active hold. Nothing changed.`;
  return `${ticket} is released: it can be dispatched again.`;
}

/**
 * The reply to an exact hold command, or undefined when `text` is not one. A bad time (e.g. 25:00)
 * gets the syntax reply. Near misses are left to the router's syntax reply.
 */
export async function handleHoldCommand(db: DatabaseSync, redactor: Redactor, text: string, deps: HoldCommandDeps): Promise<string | undefined> {
  const release = RELEASE_PATTERN.exec(text);
  if (release !== null) return releaseTicket(db, redactor, deps, release[1] ?? '');
  const hold = HOLD_PATTERN.exec(text);
  if (hold === null) return undefined;
  try {
    return await holdTicket(db, redactor, deps, hold[1] ?? '', hold[2]);
  } catch (error) {
    // Only a bad HH:MM (e.g. 25:00) throws ScheduleError here; anything else is a real failure.
    if (error instanceof ScheduleError) return HOLD_SYNTAX_REPLY;
    throw error;
  }
}
