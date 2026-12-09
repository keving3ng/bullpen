import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN-91 (Factory 2): Kevin's switch for tap-free starts. `/factory on`, `/factory off` and `/factory` (the
 * status; `/factory on` waits for the build, below), exact text in his own Telegram chat only (the owner-command
 * router; Leon's text and buttons never reach it). Default off; a switch that cannot be read counts as off. Every step that acts on it reads it again.
 */

const FACTORY_COMMAND_PATTERN = /^\/factory(?: (on|off))?$/;
const KEVIN_ACTOR = 'kevin';
export const FACTORY_SYNTAX_REPLY = 'Use exactly /factory on, /factory off or /factory.';
/**
 * Until the checked-mode start is built (it waits on Keg: one batched start request, and a release Bullpen asks
 * for itself), `/factory on` stores nothing: turning tap-free starts on must be Kevin's decision once they exist,
 * never a setting left over from before.
 */
const NOT_BUILT_REPLY = 'Tap-free starts are not built yet, so there is nothing to turn on and nothing changed. Every protected ticket still asks you.';

/** Whether Kevin has turned tap-free starts on. False when never set or when the switch cannot be read. */
export function isFactoryOn(db: DatabaseSync): boolean {
  try {
    return db.prepare('SELECT is_on FROM factory_switch WHERE id = 1').get()?.['is_on'] === 1;
  } catch {
    return false;
  }
}

function storeOff(db: DatabaseSync, now: Date): void {
  db.prepare('INSERT INTO factory_switch (id, is_on, set_at) VALUES (1, 0, ?) ON CONFLICT(id) DO UPDATE SET is_on = 0, set_at = excluded.set_at')
    .run(now.toISOString());
}

function statusReply(on: boolean): string {
  return on
    ? 'Tap-free starts are on: small, safe changes to Bullpen may start without your tap. Reply /factory off to stop them.'
    : 'Tap-free starts are off: every protected ticket asks you.';
}

/** The reply to `/factory`, `/factory on` or `/factory off`, or undefined when `text` is not exactly one of them. */
export function handleFactoryCommand(db: DatabaseSync, redactor: Redactor, text: string, now: Date = new Date()): string | undefined {
  const match = FACTORY_COMMAND_PATTERN.exec(text);
  if (match === null) return undefined;
  const wanted = match[1];
  if (wanted === undefined) return statusReply(isFactoryOn(db));
  // Logged even though it stores nothing, under a name that cannot be read as "turned on".
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: wanted === 'on' ? 'factory_on_refused_not_built' : 'factory_off' } });
  if (wanted === 'on') return NOT_BUILT_REPLY;
  storeOff(db, now);
  return statusReply(isFactoryOn(db));
}
