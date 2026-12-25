import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HEALING_KIND } from './healer.js';

export const CAP_LABEL = 'bullpen-capped';
export const CAP_CHECK_SECONDS = 7 * 24 * 60 * 60;
export const CAP_CONDITION = 'repeat_cap';
export const CAP_RELEASE_CONDITION = 'cap_release';

export interface CapText {
  description: string;
  acceptance: string;
}

export function capFingerprint(text: CapText): string {
  return createHash('sha256').update(JSON.stringify([text.description, text.acceptance])).digest('hex').slice(0, 16);
}

export function lastCap(db: DatabaseSync, ticket: string): { fingerprint: string; ts: string } | undefined {
  const row = db.prepare(
    `SELECT ts, json_extract(payload, '$.fingerprint') AS fingerprint FROM events WHERE kind = ? AND ticket = ?
       AND json_extract(payload, '$.condition') = ? AND json_extract(payload, '$.action') = 'cap' ORDER BY id DESC LIMIT 1`,
  ).get(HEALING_KIND, ticket, CAP_CONDITION);
  return row === undefined ? undefined : { fingerprint: String(row['fingerprint']), ts: String(row['ts']) };
}

export function capReleasedSince(db: DatabaseSync, ticket: string, sinceIso: string): boolean {
  return db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.condition') = ?
       AND json_extract(payload, '$.action') = 'fix' AND json_extract(payload, '$.ok') = 1 LIMIT 1`,
  ).get(HEALING_KIND, ticket, sinceIso, CAP_RELEASE_CONDITION) !== undefined;
}
