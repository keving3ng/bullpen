import type { ProjectConfig } from '../../config.js';
import { HIGH_RISK_PATHS } from '../../selfdeploy/risk.js';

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
  ...HIGH_RISK_PATHS.map((path) => (path.endsWith('/') ? `${path}**` : path)),
  'src/coordinator/docs-guard.ts', 'src/coordinator/instruction-paths.ts', 'src/coordinator/claim-lease.ts', 'src/coordinator/resume-delivery.ts',
  'src/coordinator/guarded-*.ts', 'src/coordinator/returned-review.ts', 'src/coordinator/reporter/**', 'src/coordinator/dispatch-eligibility.ts',
  'src/app.ts', 'src/main.ts', 'src/models.ts', 'src/model-roles.ts', 'scripts/**',
  'src/usage/live-limits.ts', 'src/live-override-command.ts', 'src/store/live-overrides.ts',
];

export function beckwithProjectOf(project: ProjectConfig): ProjectConfig {
  const guards = project.name === 'bullpen' ? BULLPEN_GUARD_PATHS : [];
  return { ...project, deniedPaths: [...new Set([...(project.deniedPaths ?? []), ...BECKWITH_DENIED_PATHS, ...guards])] };
}
