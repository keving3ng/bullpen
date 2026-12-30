import type { DatabaseSync } from 'node:sqlite';
import { currentHoldId, liftHold } from './holds.js';
import type { NoticeButton } from './messaging/notifier.js';
import { appendEvent } from './store/events.js';
import { activeHold } from './store/holds.js';
import type { Redactor } from './store/redact.js';

export const ACT_STAGE = 'act_and_tell';
const UNDONE_STAGE = 'act_and_tell_undone';
export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
const UNDO_PREFIX = 'undo';
const LISTED_SUFFIX = ':list';
const UNDO_PATTERN = /^undo:(\d+)(?::list)?$/;
const ACT_ACTOR = 'leon';
const KEVIN_ACTOR = 'kevin';

export type ActAction = 'hold';

export function undoButton(actEventId: number): NoticeButton {
  return { label: 'Undo', data: `${UNDO_PREFIX}:${actEventId}` };
}

export function listedUndoButton(actEventId: number, position: number): NoticeButton {
  return { label: `Undo ${position}`, data: `${UNDO_PREFIX}:${actEventId}${LISTED_SUFFIX}` };
}

export function isListedUndoTap(data: string): boolean {
  return isUndoTap(data) && data.endsWith(LISTED_SUFFIX);
}

export function isUndoTap(data: string): boolean {
  return UNDO_PATTERN.test(data);
}

interface ActRecord {
  action: ActAction;
  target: string;
  holdId: number | undefined;
  at: Date;
}

function readAct(db: DatabaseSync, eventId: number): ActRecord | undefined {
  const row = db.prepare("SELECT ts, payload FROM events WHERE id = ? AND kind = 'warn' AND actor = ?").get(eventId, ACT_ACTOR);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { stage, action, target, holdId } = payload as Record<string, unknown>;
  if (stage !== ACT_STAGE || action !== 'hold' || typeof target !== 'string') return undefined;
  return { action, target, holdId: typeof holdId === 'number' ? holdId : undefined, at: new Date(String(row['ts'])) };
}

function wasUndone(db: DatabaseSync, eventId: number): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'warn' AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.of') = ? LIMIT 1").get(UNDONE_STAGE, eventId) !== undefined;
}

export interface RecentAct {
  eventId: number;
  line: string;
  undone: boolean;
}

function lineOf(payload: Record<string, unknown>): string {
  const { line, reason } = payload;
  return typeof line === 'string' ? line : `I put a ticket on hold: ${String(reason)}.`;
}

export function recentActs(db: DatabaseSync, now: Date): RecentAct[] {
  const since = new Date(now.getTime() - UNDO_WINDOW_MS).toISOString();
  return db
    .prepare("SELECT id, payload FROM events WHERE kind = 'warn' AND actor = ? AND ts >= ? AND json_extract(payload, '$.stage') = ? ORDER BY id")
    .all(ACT_ACTOR, since, ACT_STAGE)
    .map((row) => {
      const eventId = Number(row['id']);
      return { eventId, line: lineOf(JSON.parse(String(row['payload'])) as Record<string, unknown>), undone: wasUndone(db, eventId) };
    });
}

function reverse(db: DatabaseSync, redactor: Redactor, act: ActRecord, now: Date): string {
  const hold = activeHold(db, act.target, now);
  if (hold === undefined) return `${act.target} has no active hold any more. Nothing changed.`;
  if (hold.setBy !== 'leon') return `${act.target} is held by you now, so Undo left it alone. Reply /release ${act.target} to lift it.`;
  if (act.holdId === undefined || act.holdId !== currentHoldId(db, act.target)) return `${act.target} has a different hold from the one this Undo was for, so Undo left it alone. Reply /release ${act.target} to lift it.`;
  liftHold(db, redactor, act.target, 'leon', now);
  return `${act.target} is released: it can be dispatched again.`;
}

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
