import type { DatabaseSync } from 'node:sqlite';
import { projectKeyOf } from './snapshot-build.js';

/**
 * BULLPEN-121: the shipped-change feed kgeng.dev/world turns into map tiles (functions/api/cms/output-world.ts on the
 * site). One entry per shipped change holding only a project key and the day it shipped: no ticket ids, titles or times.
 * The site rejects the whole feed for an unapproved key or an unknown field, so keys are checked here first and any
 * other project goes out as null (an unnamed neighbourhood).
 */

export const WORLD_FEED_VERSION = 1;
/** The site accepts at most this many changes per feed (src/lib/outputWorld/feed.ts). */
export const WORLD_FEED_MAX_CHANGES = 5000;
const SHIPPED_OUTCOME = 'done';

/** The site's approved project keys (src/lib/outputCity/publicNames.ts), as Kevin approved them on 2026-12-08. */
export const SITE_PUBLIC_PROJECT_KEYS: ReadonlySet<string> = new Set([
  'bullpen', 'claudespace', 'icloud-mover', 'keg-discord', 'keg-watch', 'kegclaude', 'kegrun', 'kgeng-dev', 'kwant',
  'matchamap', 'overpour', 'partiful-api', 'tv-but-better', 'vball-tracker', 'vivisualizer', 'vivoot', 'workbench',
]);

export interface WorldFeedChange {
  project: string | null;
  day: string;
}

export interface WorldFeed {
  version: typeof WORLD_FEED_VERSION;
  generated_at: string;
  changes: WorldFeedChange[];
}

export interface WorldFeedDeps {
  db: DatabaseSync;
  /** BULLPEN_PUBLIC_PROJECTS: the Bullpen project names that may be named publicly. */
  publicProjects: readonly string[];
  tz: string;
  now: () => Date;
}

function dayIn(tz: string, endedAt: string): string | undefined {
  const at = new Date(endedAt);
  if (Number.isNaN(at.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** The approved key for a Bullpen project, or null when it may not be named. */
function publicKeyOf(project: string, allowed: ReadonlySet<string>): string | null {
  if (!allowed.has(project)) return null;
  const key = projectKeyOf(project);
  return key !== undefined && SITE_PUBLIC_PROJECT_KEYS.has(key) ? key : null;
}

/** Every shipped change so far (the newest WORLD_FEED_MAX_CHANGES), oldest first, as the site expects the whole history. */
export function buildWorldFeed(deps: WorldFeedDeps): WorldFeed {
  const allowed = new Set(deps.publicProjects);
  const rows = deps.db.prepare('SELECT project, ended_at FROM runs WHERE outcome = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT ?').all(SHIPPED_OUTCOME, WORLD_FEED_MAX_CHANGES);
  const changes: WorldFeedChange[] = [];
  for (const row of rows.reverse()) {
    const day = dayIn(deps.tz, String(row['ended_at']));
    if (day !== undefined) changes.push({ project: publicKeyOf(String(row['project']), allowed), day });
  }
  return { version: WORLD_FEED_VERSION, generated_at: deps.now().toISOString(), changes };
}

/** What dedupe compares: the changes only, so a new generated_at alone sends nothing. */
export function worldFeedKey(feed: WorldFeed): string {
  return JSON.stringify(feed.changes);
}
