import type { DatabaseSync } from 'node:sqlite';
import { liftHold } from './holds.js';
import type { NoticeButton } from './messaging/notifier.js';
import { appendEvent } from './store/events.js';
import { activeHold } from './store/holds.js';
import { unmutePushes } from './store/push-mutes.js';
import type { Redactor } from './store/redact.js';

/**
 * BULLPEN-127: the Undo of a step Leon took on his own recommendation (act_and_tell). Each step is an event naming what
 * was done; the Undo button carries only that event's id, so a tap is resolved from Bullpen's own record, never from text
 * Telegram sends back. An Undo works for 24 hours, once, and only reverses what that step changed: a hold Kevin set
 * later with /hold is his and is left alone.
 */

export const ACT_STAGE = 'act_and_tell';
const UNDONE_STAGE = 'act_and_tell_undone';
export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
const UNDO_PREFIX = 'undo';
const UNDO_PATTERN = /^undo:(\d+)$/;
const ACT_ACTOR = 'leon';
const KEVIN_ACTOR = 'kevin';

export type ActAction = 'hold' | 'mute_pushes';

export function undoButton(actEventId: number): NoticeButton {
  return { label: 'Undo', data: `${UNDO_PREFIX}:${actEventId}` };
}

export function isUndoTap(data: string): boolean {
  return UNDO_PATTERN.test(data);
}

interface ActRecord {
  action: ActAction;
  target: string;
  at: Date;
}

function readAct(db: DatabaseSync, eventId: number): ActRecord | undefined {
  const row = db.prepare("SELECT ts, payload FROM events WHERE id = ? AND kind = 'warn' AND actor = ?").get(eventId, ACT_ACTOR);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { stage, action, target } = payload as Record<string, unknown>;
  if (stage !== ACT_STAGE || (action !== 'hold' && action !== 'mute_pushes') || typeof target !== 'string') return undefined;
  return { action, target, at: new Date(String(row['ts'])) };
}

function wasUndone(db: DatabaseSync, eventId: number): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'warn' AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.of') = ? LIMIT 1").get(UNDONE_STAGE, eventId) !== undefined;
}

function reverse(db: DatabaseSync, redactor: Redactor, act: ActRecord, now: Date): string {
  if (act.action === 'mute_pushes') {
    return unmutePushes(db, act.target) ? `Outside-push alerts for ${act.target} are on again.` : `${act.target} was not muted any more. Nothing changed.`;
  }
  const hold = activeHold(db, act.target, now);
  if (hold === undefined) return `${act.target} has no active hold any more. Nothing changed.`;
  if (hold.setBy !== 'leon') return `${act.target} is held by you now, so Undo left it alone. Reply /release ${act.target} to lift it.`;
  liftHold(db, redactor, act.target, 'leon', now);
  return `${act.target} is released: it can be dispatched again.`;
}

/** The reply to an Undo tap (already past the owner gate), or undefined when `data` is not an Undo button. */
export function handleUndoTap(db: DatabaseSync, redactor: Redactor, data: string, now: Date): string | undefined {
  const match = UNDO_PATTERN.exec(data);
  if (match === null) return undefined;
  const eventId = Number(match[1]);
  const act = readAct(db, eventId);
  if (act === undefined) return 'That Undo does not match anything Bullpen did. Nothing changed.';
  if (now.getTime() - act.at.getTime() > UNDO_WINDOW_MS) return 'That Undo expired after 24 hours. Nothing changed.';
  if (wasUndone(db, eventId)) return 'Already undone. Nothing changed.';
  const reply = reverse(db, redactor, act, now);
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'warn', payload: { stage: UNDONE_STAGE, of: eventId, action: act.action, target: act.target } });
  return reply;
}
