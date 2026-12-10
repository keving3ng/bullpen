import type { ProjectConfig } from '../config.js';

/**
 * BULLPEN-148: the pages a change touched, read from its changed files for the two projects whose page files map
 * one to one onto a plain URL. A page that takes a parameter (a detail page) or sits behind a login (the CMS) is
 * left out: a visitor cannot be sent there without more than a path. The home page is always photographed anyway.
 */

/** kgeng.dev: src/pages/<File>.tsx, registered in src/config/paths.ts. */
const KGENG_PAGE_ROUTES: Readonly<Record<string, string>> = {
  'About.tsx': '/about',
  'CV.tsx': '/cv',
  'Splits.tsx': '/tools/splits',
  'Recipeer.tsx': '/tools/recipeer',
  'Picks.tsx': '/picks',
  'Recipes.tsx': '/picks/recipes',
  'Trips.tsx': '/trips',
};

/** vivisualizer: web/src/pages/<file>.tsx, registered in web/src/app.tsx. */
const VIVISUALIZER_PAGE_ROUTES: Readonly<Record<string, string>> = {
  'overview.tsx': '/overview',
  'posts.tsx': '/posts',
  'trial-reels.tsx': '/trial-reels',
  'trial-queue.tsx': '/trial-queue',
  'trends.tsx': '/trends',
  'audience.tsx': '/audience',
  'collection.tsx': '/collection',
  'annotations.tsx': '/annotations',
  'experiments.tsx': '/experiments',
  'exports.tsx': '/exports',
  'tags.tsx': '/tags',
  'instagram.tsx': '/instagram',
  'settings.tsx': '/settings',
  'admin.tsx': '/admin',
  'prompts.tsx': '/prompts',
  'prompt-builder.tsx': '/prompts/new',
};

interface RoutingTable {
  repoName: string;
  pagesDirectory: string;
  routes: Readonly<Record<string, string>>;
}

const ROUTING_TABLES: readonly RoutingTable[] = [
  { repoName: 'kgeng.dev', pagesDirectory: 'src/pages/', routes: KGENG_PAGE_ROUTES },
  { repoName: 'vivisualizer', pagesDirectory: 'web/src/pages/', routes: VIVISUALIZER_PAGE_ROUTES },
];

function repoNameOf(repo: string): string {
  const lastSegment = repo.replace(/\/+$/, '').split('/').at(-1) ?? '';
  return lastSegment.replace(/\.git$/, '');
}

/**
 * The routes of the pages whose files changed, in the order the files are listed, without repeats. Empty for a
 * project whose routing is not known here. The caller caps them (MAX_EXTRA_PAGES) and photographs them under the
 * same guards as any other page.
 */
export function routesFromDiff(project: Pick<ProjectConfig, 'repo'>, changedPaths: readonly string[] | undefined): string[] {
  const table = ROUTING_TABLES.find((candidate) => candidate.repoName === repoNameOf(project.repo));
  if (table === undefined || changedPaths === undefined) return [];
  const routes = changedPaths.flatMap((path) => {
    if (!path.startsWith(table.pagesDirectory)) return [];
    const route = table.routes[path.slice(table.pagesDirectory.length)];
    return route === undefined ? [] : [route];
  });
  return [...new Set(routes)];
}

/** A page file written in ticket text, with or without a leading folder (`web/src/pages/settings.tsx`, `src/pages/About.tsx`). */
const PAGE_FILE_PATTERN = /(?<![\w/.-])(?:web\/)?src\/pages\/[A-Za-z0-9_-]+\.tsx/g;

/**
 * BULLPEN-154: the pages a change is expected to touch, predicted at dispatch from the page files its ticket names (the
 * diff itself exists only after the run). Same table and exclusions as routesFromDiff, so a wrong guess only costs a
 * before image nobody uses.
 */
export function routesFromTicketFiles(project: Pick<ProjectConfig, 'repo'>, ...texts: readonly string[]): string[] {
  const paths = texts.flatMap((text) => text.match(PAGE_FILE_PATTERN) ?? []);
  return routesFromDiff(project, paths);
}
