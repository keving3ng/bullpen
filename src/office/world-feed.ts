import type { ProjectConfig } from '../config.js';
import type { HistoryFeed } from '../history/feed.js';
import { projectKeyOf } from './snapshot-build.js';

export const WORLD_FEED_VERSION = 1;
export const WORLD_FEED_MAX_CHANGES = 5000;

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
  projects: readonly Pick<ProjectConfig, 'name' | 'workbenchProject'>[];
  publicProjects: readonly string[];
  now: () => Date;
}

function publicKeyOf(project: string | undefined, allowed: ReadonlySet<string>): string | null {
  if (project === undefined || !allowed.has(project)) return null;
  const key = projectKeyOf(project);
  return key !== undefined && SITE_PUBLIC_PROJECT_KEYS.has(key) ? key : null;
}

export function buildWorldFeed(history: HistoryFeed, deps: WorldFeedDeps): WorldFeed {
  const allowed = new Set(deps.publicProjects);
  const names = new Map(deps.projects.map((project) => [project.workbenchProject, project.name]));
  const changes = history.days.flatMap((entry) => entry.changes.map((change) => ({ project: publicKeyOf(names.get(change.project), allowed), day: entry.day })));
  return { version: WORLD_FEED_VERSION, generated_at: deps.now().toISOString(), changes: changes.slice(-WORLD_FEED_MAX_CHANGES) };
}

export function worldFeedKey(feed: WorldFeed): string {
  return JSON.stringify(feed.changes);
}
