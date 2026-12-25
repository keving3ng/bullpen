import type { ProjectConfig } from '../config.js';
import type { HistoryFeed } from '../history/feed.js';
import { projectKeyOf } from './snapshot-build.js';

/**
 * BULLPEN-121: the shipped-change feed kgeng.dev/world turns into map tiles (functions/api/cms/output-world.ts on the
 * site). One entry per shipped change holding only a project key and the day it shipped: no ticket ids, titles or times.
 * The site rejects the whole feed for an unapproved key or an unknown field, so keys are checked here first and any
 * other project goes out as null (an unnamed neighbourhood).
 * BULLPEN-96: the changes and their days are the shipped history's (src/history/), the same record the private
 * scoreboard counts, so the city and the scoreboard never disagree on what shipped when.
 */

export const WORLD_FEED_VERSION = 1;
/** The site accepts at most this many changes per feed (src/lib/outputWorld/feed.ts). */
export const WORLD_FEED_MAX_CHANGES = 5000;

/** The site's approved project keys (src/lib/outputCity/publicNames.ts), as Kevin approved them on 2026-12-08. */
export const SITE_PUBLIC_PROJECT_KEYS: ReadonlySet<string> = new Set([
  'boardroom', 'bullpen', 'claudespace', 'icloud-mover', 'keg-discord', 'keg-watch', 'kegclaude', 'kegrun', 'kgeng-dev', 'kwant',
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
  /** Bullpen's projects, to name a Workbench project the way Bullpen does. */
  projects: readonly Pick<ProjectConfig, 'name' | 'workbenchProject'>[];
  /** BULLPEN_PUBLIC_PROJECTS: the Bullpen project names that may be named publicly. */
  publicProjects: readonly string[];
  now: () => Date;
}

/** The approved key for a Bullpen project, or null when it may not be named. */
function publicKeyOf(project: string | undefined, allowed: ReadonlySet<string>): string | null {
  if (project === undefined || !allowed.has(project)) return null;
  const key = projectKeyOf(project);
  return key !== undefined && SITE_PUBLIC_PROJECT_KEYS.has(key) ? key : null;
}

/** Every shipped change in the history (the newest WORLD_FEED_MAX_CHANGES), oldest first, as the site expects the whole history. */
export function buildWorldFeed(history: HistoryFeed, deps: WorldFeedDeps): WorldFeed {
  const allowed = new Set(deps.publicProjects);
  const names = new Map(deps.projects.map((project) => [project.workbenchProject, project.name]));
  const changes = history.days.flatMap((entry) => entry.changes.map((change) => ({ project: publicKeyOf(names.get(change.project), allowed), day: entry.day })));
  return { version: WORLD_FEED_VERSION, generated_at: deps.now().toISOString(), changes: changes.slice(-WORLD_FEED_MAX_CHANGES) };
}

/** What dedupe compares: the changes only, so a new generated_at alone sends nothing. */
export function worldFeedKey(feed: WorldFeed): string {
  return JSON.stringify(feed.changes);
}
