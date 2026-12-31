import { repoSlugOf } from './clients/github-pulls.js';
import type { GithubTokenSecretName, ProjectConfig } from './config.js';

export const INFRA_PROJECT_ID = 'infra';
const INFRA_TOOL_NAME = 'jonas-config';
const INFRA_TICKET_PREFIX = 'INFRA';

export const INFRA_DENIED_PATHS: readonly string[] = [
  'services/openbao/**',
  'services/github-runners/**',
  'services/agent-launcher/**',
  'services/caddy/**',
  'services/verdaccio/**',
  'services/manifest.yml',
  'services/keg-config/catalog.json',
  'setup/**',
  'scripts/**',
  'services/keg-config/keg_config/**',
  'services/keg-config/**/*.py',
  'services/keg-config/**/*.sh',
  'services/keg-config/Dockerfile',
  'services/keg-config/compose.yaml',
  'services/keg-config/bullpen-protected.txt',
  '**/*setup*.sh',
  '.github/**',
  '**/CLAUDE.md',
  '**/CLAUDE.local.md',
  '**/AGENTS.md',
  '**/AGENTS.override.md',
  '**/GEMINI.md',
  '**/.codex/**',
  '**/.gemini/**',
  '**/.cursorrules',
  '**/.windsurfrules',
  '**/.claude/**',
  '**/.cursor/**',
  '**/.mcp.json',
  '**/.gitattributes',
  '**/.gitmodules',
];

export function infraBranchProject(repo: string, readTokenSecret: GithubTokenSecretName): ProjectConfig {
  return {
    name: INFRA_PROJECT_ID,
    kind: 'code',
    workbenchProject: INFRA_PROJECT_ID,
    repo,
    testCommand: [],
    deploy: { kind: 'none' },
    githubTokenSecret: readTokenSecret,
    deniedPaths: [...INFRA_DENIED_PATHS],
    sideBranch: true,
  };
}

function repoKey(repo: string): string | undefined {
  const slug = repoSlugOf(repo);
  return slug === undefined ? undefined : `${slug.owner}/${slug.repo}`.toLowerCase();
}

function isInfraRepo(repo: string, infraRepo: string | undefined): boolean {
  const key = repoKey(repo);
  if (key !== undefined && key === infraRepo) return true;
  return repo.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '').endsWith(`/${INFRA_TOOL_NAME}`);
}

function isSecondRoute(project: ProjectConfig, infraRepo: string | undefined): boolean {
  const name = project.name.toLowerCase();
  return name === INFRA_PROJECT_ID || name === INFRA_TOOL_NAME
    || project.workbenchProject.toLowerCase() === INFRA_PROJECT_ID
    || project.ticketPrefix?.toUpperCase() === INFRA_TICKET_PREFIX
    || isInfraRepo(project.repo, infraRepo);
}

export function infraBranchProblems(projects: readonly ProjectConfig[], repo: string, switchedOn: boolean): string[] {
  const infraRepo = repoKey(repo);
  const taken = projects.filter((project) => isSecondRoute(project, infraRepo)).map((project) => project.name);
  return [
    ...(switchedOn && infraRepo === undefined ? ['BULLPEN_INFRA_BRANCHES needs BULLPEN_KEG_CLI_REPO to be a github.com repository'] : []),
    ...(taken.length === 0 ? [] : [`an infra or jonas-config entry in the projects file is not allowed; use BULLPEN_INFRA_BRANCHES (remove ${taken.join(', ')})`]),
  ];
}
