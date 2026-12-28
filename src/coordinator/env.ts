import { join } from 'node:path';
import type { GitIdentity } from '../config.js';
import { REVIEWER_AUTH_FILE_ENV } from '../selfdeploy/reviewer-env.js';
import { OPENROUTER_BASE_URL } from '../usage/failover.js';

export const GITHUB_CREDENTIAL_HELPER = '!f(){ echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
const GITHUB_HELPER_KEY = 'credential.https://github.com.helper';
const INHERITED_KEYS = ['PATH', 'BULLPEN_RUNTIME_SETTINGS'];
const CLAUDE_CONFIG_DIR_NAME = '.claude';

export type ClaudeAuth = { kind: 'oauth'; token: string } | { kind: 'api_key'; key: string; budgetUsd?: number } | { kind: 'openrouter'; token: string };

export interface RunEnvInput {
  claudeAuth: ClaudeAuth;
  githubToken: string | undefined;
  gitCredentialHelper?: string;
  kegUrl: string;
  kegTokenFile: string;
  workbenchReadUrl: string;
  selfDeployFile: string;
  reviewerAuthFile?: string;
  agent: string;
  ticketId: string;
  resultFile: string;
  gitIdentity: GitIdentity;
  worktreeDir: string;
  coordHome: string;
  memoryProjectDir: string;
  memorySharedDir: string;
  processEnv: NodeJS.ProcessEnv;
}

export function buildGitIdentityEnv(identity: GitIdentity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

export function buildGitAuthEnv(githubToken: string): Record<string, string> {
  return {
    GITHUB_TOKEN: githubToken,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: GITHUB_HELPER_KEY,
    GIT_CONFIG_VALUE_0: GITHUB_CREDENTIAL_HELPER,
  };
}

export function buildHardenedGitAuthEnv(githubToken: string, safeDirectory: string): Record<string, string> {
  return { GITHUB_TOKEN: githubToken, ...hardenedGitConfigEnv(GITHUB_CREDENTIAL_HELPER, safeDirectory) };
}

export function hardenedGitConfigEnv(helper: string, safeDirectory: string): Record<string, string> {
  const pairs: Array<[string, string]> = [
    ['credential.helper', ''],
    [GITHUB_HELPER_KEY, helper],
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['safe.directory', safeDirectory],
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

export function buildClaudeAuthEnv(auth: ClaudeAuth): Record<string, string> {
  if (auth.kind === 'oauth') return { CLAUDE_CODE_OAUTH_TOKEN: auth.token };
  if (auth.kind === 'api_key') return { ANTHROPIC_API_KEY: auth.key };
  return { ANTHROPIC_BASE_URL: OPENROUTER_BASE_URL, ANTHROPIC_AUTH_TOKEN: auth.token, ANTHROPIC_API_KEY: '' };
}

function inheritedEnv(processEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_KEYS) {
    const value = processEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export interface RunTicketText {
  title: string;
  acceptance: string;
}

export const MAX_TICKET_TITLE_ENV_CHARS = 120;
export const MAX_TICKET_ACCEPTANCE_ENV_CHARS = 4000;
const CONTROL_CHARS_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

export function envSafe(text: string, maxChars: number): string {
  return text.replace(CONTROL_CHARS_EXCEPT_NEWLINE, '').slice(0, maxChars);
}

export function buildTicketEnv(ticket: RunTicketText): Record<string, string> {
  return {
    BULLPEN_TICKET_TITLE: envSafe(ticket.title, MAX_TICKET_TITLE_ENV_CHARS),
    BULLPEN_TICKET_ACCEPTANCE: envSafe(ticket.acceptance, MAX_TICKET_ACCEPTANCE_ENV_CHARS),
  };
}

export function buildRunEnv(input: RunEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    ...inheritedEnv(input.processEnv),
    HOME: input.coordHome,
    CLAUDE_CONFIG_DIR: join(input.coordHome, CLAUDE_CONFIG_DIR_NAME),
    ...buildClaudeAuthEnv(input.claudeAuth),
    ...(input.githubToken === undefined ? {} : buildHardenedGitAuthEnv(input.githubToken, input.worktreeDir)),
    ...(input.gitCredentialHelper === undefined ? {} : hardenedGitConfigEnv(input.gitCredentialHelper, input.worktreeDir)),
    ...buildGitIdentityEnv(input.gitIdentity),
    KEG_URL: input.kegUrl,
    KEG_TOKEN_FILE: input.kegTokenFile,
    KEG_AGENT: input.agent,
    BULLPEN_WORKBENCH_READ_URL: input.workbenchReadUrl,
    BULLPEN_SELF_DEPLOY_FILE: input.selfDeployFile,
    WORKBENCH_TASK_ID: input.ticketId,
    BULLPEN_RESULT_FILE: input.resultFile,
    BULLPEN_MEMORY_PROJECT: input.memoryProjectDir,
    BULLPEN_MEMORY_SHARED: input.memorySharedDir,
  };
  if (input.reviewerAuthFile !== undefined) env[REVIEWER_AUTH_FILE_ENV] = input.reviewerAuthFile;
  return env;
}
