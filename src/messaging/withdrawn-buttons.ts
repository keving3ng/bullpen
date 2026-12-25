import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const BUTTON_WITHDRAWN_KIND = 'button_withdrawn';
const EVENT_ID_PATTERN = /^[a-z]+:(\d+)(?::|$)/;

export function eventIdOfButton(data: string): number | undefined {
  const match = EVENT_ID_PATTERN.exec(data);
  return match === null ? undefined : Number(match[1]);
}

export function recordWithdrawnButton(db: DatabaseSync, redactor: Redactor, data: string): void {
  const eventId = eventIdOfButton(data);
  if (eventId === undefined) return;
  appendEvent(db, redactor, { actor: 'bullpen', kind: BUTTON_WITHDRAWN_KIND, payload: { data, eventId } });
}

export function isWithdrawnButton(db: DatabaseSync, data: string): boolean {
  const eventId = eventIdOfButton(data);
  if (eventId === undefined) return false;
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = ? AND json_extract(payload, '$.eventId') = ? LIMIT 1").get(BUTTON_WITHDRAWN_KIND, eventId);
  return row !== undefined;
}
