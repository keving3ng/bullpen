import type { DatabaseSync } from 'node:sqlite';

export interface ReleaseNowRequest {
  requestedAt: string;
  ref: string;
  status: string | undefined;
}

export function readReleaseNow(db: DatabaseSync): ReleaseNowRequest | undefined {
  const raw = db.prepare('SELECT requested_at, ref, status FROM release_now WHERE id = 1').get();
  if (raw === undefined) return undefined;
  const status = raw['status'];
  return { requestedAt: String(raw['requested_at']), ref: String(raw['ref']), status: typeof status === 'string' ? status : undefined };
}

export function startReleaseNow(db: DatabaseSync, requestedAt: string, ref: string): void {
  db.prepare(
    'INSERT INTO release_now (id, requested_at, ref, status) VALUES (1, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET requested_at = excluded.requested_at, ref = excluded.ref, status = NULL',
  ).run(requestedAt, ref);
}

export function setReleaseNowStatus(db: DatabaseSync, ref: string, status: string): void {
  db.prepare('UPDATE release_now SET status = ? WHERE id = 1 AND ref = ?').run(status, ref);
}

export function endReleaseNow(db: DatabaseSync, ref: string): void {
  db.prepare('DELETE FROM release_now WHERE id = 1 AND ref = ?').run(ref);
}
