import type { DatabaseSync } from 'node:sqlite';

export type LiveOverrideName = 'sprint' | 'run_limit' | 'beckwith_run_limit' | 'beckwith_always' | 'starts_paused';

export interface LiveOverride {
  value: number;
  setBy: string;
  setAt: Date;
}

export function readLiveOverride(db: DatabaseSync, name: LiveOverrideName): LiveOverride | undefined {
  const row = db.prepare('SELECT value, set_by, set_at FROM live_overrides WHERE name = ?').get(name);
  if (row === undefined) return undefined;
  return { value: Number(row['value']), setBy: String(row['set_by']), setAt: new Date(String(row['set_at'])) };
}

export function writeLiveOverride(db: DatabaseSync, name: LiveOverrideName, override: LiveOverride): void {
  db.prepare(
    `INSERT INTO live_overrides (name, value, set_by, set_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, set_by = excluded.set_by, set_at = excluded.set_at`,
  ).run(name, override.value, override.setBy, override.setAt.toISOString());
}

export function clearLiveOverride(db: DatabaseSync, name: LiveOverrideName): void {
  db.prepare('DELETE FROM live_overrides WHERE name = ?').run(name);
}
