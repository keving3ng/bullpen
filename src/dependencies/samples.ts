import type { DatabaseSync } from 'node:sqlite';

export const DEPENDENCIES = ['Workbench', 'vault', 'Keg', 'GitHub', 'Claude', 'host memory', 'host disk'] as const;
export type Dependency = (typeof DEPENDENCIES)[number];

export const SAMPLE_RETENTION_MS = 14 * 24 * 60 * 60_000;

export interface Observation {
  ok: boolean;
  latencyMs?: number;
}

export interface Sample extends Observation {
  at: number;
}

export function recordSample(db: DatabaseSync, dependency: Dependency, at: number, observation: Observation): void {
  db.prepare('INSERT OR REPLACE INTO dependency_samples (dependency, at, ok, latency_ms) VALUES (?, ?, ?, ?)')
    .run(dependency, at, Number(observation.ok), observation.latencyMs === undefined ? null : Math.round(observation.latencyMs));
}

export function pruneSamples(db: DatabaseSync, now: number): void {
  db.prepare('DELETE FROM dependency_samples WHERE at < ?').run(now - SAMPLE_RETENTION_MS);
}

export function samplesBetween(db: DatabaseSync, dependency: Dependency, from: number, to: number): Sample[] {
  return db.prepare('SELECT at, ok, latency_ms FROM dependency_samples WHERE dependency = ? AND at >= ? AND at <= ? ORDER BY at').all(dependency, from, to).map((row) => ({
    at: Number(row['at']),
    ok: Number(row['ok']) === 1,
    ...(row['latency_ms'] === null ? {} : { latencyMs: Number(row['latency_ms']) }),
  }));
}
