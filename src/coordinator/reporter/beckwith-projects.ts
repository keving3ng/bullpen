import type { ProjectConfig } from '../../config.js';

export const BECKWITH_REFUSED_PROJECTS: ReadonlySet<string> = new Set([
  'bullpen', 'infra', 'workbench', 'kegclaude', 'boardroom', 'coffer', 'jem', 'jem-site', 'vball-tracker', 'keg-discord', 'keg-config',
]);
export const BECKWITH_REFUSED_WORKBENCH_PROJECTS: ReadonlySet<string> = new Set(['bullpen', 'bench', 'agentconfig', 'infra']);

export const BECKWITH_REVIEWED_PROJECT_NAMES: ReadonlySet<string> = new Set(['bullpen', 'workbench']);

export function beckwithNamesOf(listed: readonly string[]): string[] {
  return listed.length === 0 ? [] : [...new Set([...listed, ...BECKWITH_REVIEWED_PROJECT_NAMES])];
}

export const BECKWITH_DENIED_PATHS: readonly string[] = [
  '.github/**', '**/AGENTS.md', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/**', '**/.mcp.json',
  '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/docker-compose*', '**/compose.yml', '**/compose.yaml', '**/keg.json', '**/.dockerignore',
  '**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/requirements*.txt', '**/pyproject.toml', '**/uv.lock',
];

const BULLPEN_GUARD_PATHS: readonly string[] = [
  'src/coordinator/docs-guard.ts', 'src/coordinator/instruction-paths.ts', 'src/coordinator/workflow-triggers.ts', 'src/coordinator/claim-lease.ts', 'src/coordinator/resume-delivery.ts',
  'src/coordinator/guarded-*.ts', 'src/coordinator/returned-review.ts', 'src/coordinator/denied-paths.ts', 'src/coordinator/side-branch.ts',
  'src/coordinator/reporter/**', 'src/store/redact.ts', 'src/dispatch-authority.ts', 'src/selfdeploy/**', 'src/release/**',
  'src/app.ts', 'src/config.ts', 'src/models.ts', 'src/model-roles.ts', 'src/untrusted.ts', 'src/coordinator/supervisor.ts', 'scripts/**',
  'src/main.ts', 'src/isolation.ts', 'src/coordinator/git.ts', 'src/coordinator/env.ts', 'src/coordinator/dispatch-eligibility.ts',
  'src/usage/live-limits.ts', 'src/live-override-command.ts', 'src/store/live-overrides.ts', 'src/owner-router.ts', 'src/telegram.ts',
];

export function beckwithProjectOf(project: ProjectConfig): ProjectConfig {
  const guards = project.name === 'bullpen' ? BULLPEN_GUARD_PATHS : [];
  return { ...project, deniedPaths: [...new Set([...(project.deniedPaths ?? []), ...BECKWITH_DENIED_PATHS, ...guards])] };
}
