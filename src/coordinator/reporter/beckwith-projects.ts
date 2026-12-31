import { posix } from 'node:path';
import { deliveryModeOf } from '../../config.js';
import type { ProjectConfig } from '../../config.js';
import { HIGH_RISK_PATHS } from '../../selfdeploy/risk.js';
import { deniedPatternProblem } from '../denied-paths.js';
import { SELF_DEPLOY_SERVICE } from '../../selfdeploy/submit.js';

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

const JONAS_DEPLOY_PATHS: readonly string[] = ['**/scripts/**', '**/deploy/**', '**/Makefile', '**/makefile', '**/GNUmakefile', '**/*.mk', '**/justfile', '**/Justfile', '**/.justfile', '**/*.just', '**/Taskfile*.yml', '**/Taskfile*.yaml', '**/taskfile*.yml', '**/taskfile*.yaml', '**/*.sh', '**/bin/**', '**/tools/**', '**/ops/**'];
const COMMAND_WORD_BREAK = /[\s;&|()<>"'=]+/;
const TRAILING_SLASH = /\/$/;

function isNameablePath(word: string): boolean {
  return !word.startsWith('-') && !/[*?]/.test(word) && deniedPatternProblem(word) === undefined;
}

function commandFilesOf(command: readonly string[]): string[] {
  return command.flatMap((argument) => argument.split(COMMAND_WORD_BREAK)).map((word) => posix.normalize(word).replace(TRAILING_SLASH, '')).filter(isNameablePath).flatMap((word) => [word, `${word}/**`]);
}

export function deploysAfterBeckwithPush(project: ProjectConfig): boolean {
  return project.deploy.kind === 'keg' && project.deploy.kegService !== SELF_DEPLOY_SERVICE
    && deliveryModeOf(project) === 'push' && !BECKWITH_REVIEWED_PROJECT_NAMES.has(project.name);
}

function guardPathsOf(project: ProjectConfig): readonly string[] {
  if (project.name === 'bullpen' || project.workbenchProject === 'bullpen') return BULLPEN_GUARD_PATHS;
  if (project.deploy.kind !== 'keg' || !deploysAfterBeckwithPush(project)) return [];
  return [...JONAS_DEPLOY_PATHS, ...commandFilesOf(project.deploy.deployCommand)];
}

export function beckwithProjectOf(project: ProjectConfig): ProjectConfig {
  const guards = guardPathsOf(project);
  return { ...project, deniedPaths: [...new Set([...(project.deniedPaths ?? []), ...BECKWITH_DENIED_PATHS, ...guards])] };
}
