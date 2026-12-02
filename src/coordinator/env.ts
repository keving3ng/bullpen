import { join } from 'node:path';
import type { GitIdentity } from '../config.js';

/** Git credential helper that reads the token from the env at call time, so the token never appears on a command line. */
export const GITHUB_CREDENTIAL_HELPER = '!f(){ echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
const GITHUB_HELPER_KEY = 'credential.https://github.com.helper';
/** Only PATH comes from Bullpen's own env; HOME is the run's own home dir, never root's. */
const INHERITED_KEYS = ['PATH'];
const CLAUDE_CONFIG_DIR_NAME = '.claude';

export interface RunEnvInput {
  claudeToken: string;
  githubToken: string;
  kegUrl: string;
  kegConnectIp: string | undefined;
  kegTokenFile: string;
  agent: string;
  ticketId: string;
  resultFile: string;
  gitIdentity: GitIdentity;
  /** The coordinator's per-run HOME (`${data}/run/<id>/home`, owned by coord); its Claude config lives in `.claude` under it. */
  coordHome: string;
  processEnv: NodeJS.ProcessEnv;
}

/** Commit identity env (the container has no git config): commits are made on Kevin's behalf. */
export function buildGitIdentityEnv(identity: GitIdentity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

/** Git auth env: the token travels only in GITHUB_TOKEN; git reads it through the credential helper. */
export function buildGitAuthEnv(githubToken: string): Record<string, string> {
  return {
    GITHUB_TOKEN: githubToken,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: GITHUB_HELPER_KEY,
    GIT_CONFIG_VALUE_0: GITHUB_CREDENTIAL_HELPER,
  };
}

function inheritedEnv(processEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_KEYS) {
    const value = processEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Builds the coordinator's complete environment: an allowlist, nothing else inherited. */
export function buildRunEnv(input: RunEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    ...inheritedEnv(input.processEnv),
    HOME: input.coordHome,
    CLAUDE_CONFIG_DIR: join(input.coordHome, CLAUDE_CONFIG_DIR_NAME),
    CLAUDE_CODE_OAUTH_TOKEN: input.claudeToken,
    ...buildGitAuthEnv(input.githubToken),
    ...buildGitIdentityEnv(input.gitIdentity),
    KEG_URL: input.kegUrl,
    KEG_TOKEN_FILE: input.kegTokenFile,
    KEG_AGENT: input.agent,
    WORKBENCH_TASK_ID: input.ticketId,
    BULLPEN_RESULT_FILE: input.resultFile,
  };
  if (input.kegConnectIp !== undefined) env['KEG_CONNECT_IP'] = input.kegConnectIp;
  return env;
}
