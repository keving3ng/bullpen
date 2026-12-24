import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HEALING_KIND } from './healer.js';

/** A capped ticket carries this label; Workbench's hold_cleared condition keeps it parked while the label is on. */
export const CAP_LABEL = 'bullpen-capped';
/** Weekly re-check for a capped ticket (the same cadence as the other parked waits). */
export const CAP_CHECK_SECONDS = 7 * 24 * 60 * 60;
/** Healing event condition written when a ticket is capped; its fingerprint is the text at that time. */
export const CAP_CONDITION = 'repeat_cap';
/** Healing condition whose successful fix removes the cap label after the failure's text changed. */
export const CAP_RELEASE_CONDITION = 'cap_release';

export interface CapText {
  description: string;
  acceptance: string;
}

/** The ticket's text, hashed: a changed description or acceptance is a changed fingerprint. */
export function capFingerprint(text: CapText): string {
  return createHash('sha256').update(JSON.stringify([text.description, text.acceptance])).digest('hex').slice(0, 16);
}

/** The fingerprint recorded when the ticket was last capped, with the time of that event. */
export function lastCap(db: DatabaseSync, ticket: string): { fingerprint: string; ts: string } | undefined {
  const row = db.prepare(
    `SELECT ts, json_extract(payload, '$.fingerprint') AS fingerprint FROM events WHERE kind = ? AND ticket = ?
       AND json_extract(payload, '$.condition') = ? AND json_extract(payload, '$.action') = 'cap' ORDER BY id DESC LIMIT 1`,
  ).get(HEALING_KIND, ticket, CAP_CONDITION);
  return row === undefined ? undefined : { fingerprint: String(row['fingerprint']), ts: String(row['ts']) };
}

/** The cap was already released since `sinceIso` (a successful release fix), so it may not be released again. */
export function capReleasedSince(db: DatabaseSync, ticket: string, sinceIso: string): boolean {
  return db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.condition') = ?
       AND json_extract(payload, '$.action') = 'fix' AND json_extract(payload, '$.ok') = 1 LIMIT 1`,
  ).get(HEALING_KIND, ticket, sinceIso, CAP_RELEASE_CONDITION) !== undefined;
}
