import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const FACTORY_COMMAND_PATTERN = /^\/factory(?: (on|off))?$/;
const KEVIN_ACTOR = 'kevin';
export const FACTORY_SYNTAX_REPLY = 'Use exactly /factory on, /factory off or /factory.';
const NOT_BUILT_REPLY = 'This switch is not built yet, so there is nothing to turn on and nothing changed. Ordinary Bullpen tickets you or your Mac agent filed already start by themselves; every other protected ticket still asks you.';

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
    : 'This switch is off. Ordinary Bullpen tickets you or your Mac agent filed start by themselves; every other protected ticket asks you.';
}

export function handleFactoryCommand(db: DatabaseSync, redactor: Redactor, text: string, now: Date = new Date()): string | undefined {
  const match = FACTORY_COMMAND_PATTERN.exec(text);
  if (match === null) return undefined;
  const wanted = match[1];
  if (wanted === undefined) return statusReply(isFactoryOn(db));
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: wanted === 'on' ? 'factory_on_refused_not_built' : 'factory_off' } });
  if (wanted === 'on') return NOT_BUILT_REPLY;
  storeOff(db, now);
  return statusReply(isFactoryOn(db));
}
