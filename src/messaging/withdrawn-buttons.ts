import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * A button on a question that was withdrawn (by the one-time queue clear): a tap on it must do nothing, so an old
 * button can never answer a question Kevin no longer has open. Each withdrawn button's callback data is recorded.
 */
export const BUTTON_WITHDRAWN_KIND = 'button_withdrawn';

export function recordWithdrawnButton(db: DatabaseSync, redactor: Redactor, data: string): void {
  appendEvent(db, redactor, { actor: 'bullpen', kind: BUTTON_WITHDRAWN_KIND, payload: { data } });
}

export function isWithdrawnButton(db: DatabaseSync, data: string): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = ? AND json_extract(payload, '$.data') = ? LIMIT 1").get(BUTTON_WITHDRAWN_KIND, data);
  return row !== undefined;
}
