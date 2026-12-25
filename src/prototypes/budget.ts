import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { UNSTARTED_RUN_OUTCOMES } from '../dispatch-authority.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import { isPrototypeChange } from '../store/prototypes.js';

const UNSPENT_RUN_OUTCOMES: readonly string[] = [...UNSTARTED_RUN_OUTCOMES, RELEASE_STOP_OUTCOME];

export const FIRST_VERSION_RUNS = 6;
export const FOLLOW_UP_RUNS = 4;
export const PROTOTYPE_BUDGET_REASON = 'this prototype used its automatic runs; Kevin must ask for a change or start it himself';
export const PROTOTYPE_BUSY_REASON = 'another prototype is building; they build one at a time';

export function automaticRuns(db: DatabaseSync, project: string, name: string): { used: number; allowed: number } {
  const last = db.prepare('SELECT MAX(at) AS at FROM prototype_changes WHERE name = ?').get(name)?.['at'];
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM runs WHERE project = ? AND started_at >= ?
      AND ticket NOT IN (SELECT ticket FROM prototype_changes) AND COALESCE(started_by, 'auto') <> 'tap'
      AND COALESCE(outcome, '') NOT IN (${UNSPENT_RUN_OUTCOMES.map(() => '?').join(', ')})`)
    .get(project, typeof last === 'string' ? last : '', ...UNSPENT_RUN_OUTCOMES);
  return { used: Number(row?.['n'] ?? 0), allowed: typeof last === 'string' ? FOLLOW_UP_RUNS : FIRST_VERSION_RUNS };
}

export function refusePrototypeStart(
  db: DatabaseSync,
  project: ProjectConfig,
  ticket: string,
  activeProjects: readonly string[],
  projects: readonly ProjectConfig[],
): string | undefined {
  if (project.prototype === undefined) return undefined;
  const building = projects.some((other) => other.prototype !== undefined && other.name !== project.name && activeProjects.includes(other.name));
  if (building) return PROTOTYPE_BUSY_REASON;
  if (isPrototypeChange(db, ticket)) return undefined;
  const { used, allowed } = automaticRuns(db, project.name, project.prototype);
  return used >= allowed ? PROTOTYPE_BUDGET_REASON : undefined;
}
