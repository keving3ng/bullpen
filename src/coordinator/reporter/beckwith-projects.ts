import type { ProjectConfig } from '../../config.js';

export const BECKWITH_REFUSED_PROJECTS: ReadonlySet<string> = new Set([
  'bullpen', 'infra', 'workbench', 'kegclaude', 'boardroom', 'coffer', 'jem', 'jem-site', 'vball-tracker', 'keg-discord', 'keg-config',
]);
export const BECKWITH_REFUSED_WORKBENCH_PROJECTS: ReadonlySet<string> = new Set(['bullpen', 'bench', 'agentconfig', 'infra']);

export const BECKWITH_EXTRA_PROJECT_NAMES: ReadonlySet<string> = new Set(['bullpen', 'workbench']);

export const BECKWITH_DENIED_PATHS: readonly string[] = [
  '.github/**', '**/AGENTS.md', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/**', '**/.mcp.json',
  '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/docker-compose*', '**/compose.yml', '**/compose.yaml',
];

export function beckwithProjectOf(project: ProjectConfig): ProjectConfig {
  return { ...project, deniedPaths: [...new Set([...(project.deniedPaths ?? []), ...BECKWITH_DENIED_PATHS])] };
}
