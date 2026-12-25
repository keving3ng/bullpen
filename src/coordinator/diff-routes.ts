import type { ProjectConfig } from '../config.js';

const KGENG_PAGE_ROUTES: Readonly<Record<string, string>> = {
  'About.tsx': '/about',
  'CV.tsx': '/cv',
  'Splits.tsx': '/tools/splits',
  'Recipeer.tsx': '/tools/recipeer',
  'Picks.tsx': '/picks',
  'Recipes.tsx': '/picks/recipes',
  'Trips.tsx': '/trips',
};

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

const PAGE_FILE_PATTERN = /(?<![\w/.-])(?:web\/)?src\/pages\/[A-Za-z0-9_-]+\.tsx/g;

export function routesFromTicketFiles(project: Pick<ProjectConfig, 'repo'>, ...texts: readonly string[]): string[] {
  const paths = texts.flatMap((text) => text.match(PAGE_FILE_PATTERN) ?? []);
  return routesFromDiff(project, paths);
}
