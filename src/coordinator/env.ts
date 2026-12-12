import { join } from 'node:path';
import type { GitIdentity } from '../config.js';
import { REVIEWER_AUTH_FILE_ENV } from '../selfdeploy/reviewer-env.js';
import { OPENROUTER_BASE_URL } from '../usage/failover.js';

/** Git credential helper that reads the token from the env at call time, so the token never appears on a command line. */
export const GITHUB_CREDENTIAL_HELPER = '!f(){ echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
const GITHUB_HELPER_KEY = 'credential.https://github.com.helper';
/** Only PATH and the self-deploy objected flag (BULLPEN-142) come from Bullpen's own env; HOME is the run's own home dir, never root's. */
const INHERITED_KEYS = ['PATH', 'BULLPEN_SELF_DEPLOY_OBJECTED', 'BULLPEN_RUNTIME_SETTINGS'];
const CLAUDE_CONFIG_DIR_NAME = '.claude';

/**
 * How the coordinator authenticates to Claude: the subscription OAuth token, the plan's API credit key, or (BULLPEN-159
 * tier 3) an OpenRouter key. Exactly one credential, never two.
 */
export type ClaudeAuth = { kind: 'oauth'; token: string } | { kind: 'api_key'; key: string } | { kind: 'openrouter'; token: string };

export interface RunEnvInput {
  claudeAuth: ClaudeAuth;
  /** Undefined for a denied_paths project (BULLPEN-62): the coordinator gets no GitHub credential, Bullpen pushes. */
  githubToken: string | undefined;
  /** A prototype run's credential helper, used instead of githubToken. */
  gitCredentialHelper?: string;
  kegUrl: string;
  kegTokenFile: string;
  /** Where the self-deploy script records Keg's self_deploy_id, in the run's own dir (a volume). */
  selfDeployFile: string;
  /** Self-deploy project only: the file holding the reviewer's Claude credential (see reviewer-auth.ts). Undefined for every other project. */
  reviewerAuthFile?: string;
  agent: string;
  ticketId: string;
  resultFile: string;
  gitIdentity: GitIdentity;
  /** The run's worktree (the coordinator's cwd): its git's explicit safe.directory. */
  worktreeDir: string;
  /** The coordinator's per-run HOME (`${data}/run/<id>/home`, owned by coord); its Claude config lives in `.claude` under it. */
  coordHome: string;
  /** The run's project memory area (`${data}/memory/projects/<p>`, coord-owned). */
  memoryProjectDir: string;
  /** The memory area shared by all projects (`${data}/memory/shared`, coord-owned). Never Leon's area. */
  memorySharedDir: string;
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

/**
 * BULLPEN-62: the auth env for token-bearing git Bullpen itself runs (setup clone/fetch, tool-cache fetch, guarded
 * seed and push), hardened against config a coordinator could have planted in the repository it runs in. Command-scope
 * config (GIT_CONFIG_COUNT) is read after the repository's own, so: an empty `credential.helper` first empties the
 * helper list (repo-planted `credential.helper` and `credential.<url>.helper` included, so none ever sees the token
 * on fill or approve), then only Bullpen's GitHub helper is added; `core.hooksPath=/dev/null` and
 * `core.fsmonitor=false` stop repo hooks and fsmonitor commands; `safe.directory` names the repository explicitly.
 */
export function buildHardenedGitAuthEnv(githubToken: string, safeDirectory: string): Record<string, string> {
  return { GITHUB_TOKEN: githubToken, ...hardenedGitConfigEnv(GITHUB_CREDENTIAL_HELPER, safeDirectory) };
}

/** The hardened git config with the given GitHub credential helper (a prototype run's asks Keg instead). */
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

/**
 * Exactly one Claude credential: CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or OpenRouter's ANTHROPIC_AUTH_TOKEN with
 * its base URL and ANTHROPIC_API_KEY present but empty (so Claude Code never falls back to another Anthropic key).
 */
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

/** The ticket text a coordinator's tools may need (the self-deploy reviewer and Keg's title): untrusted data, never authority. */
export interface RunTicketText {
  title: string;
  acceptance: string;
}

export const MAX_TICKET_TITLE_ENV_CHARS = 120;
export const MAX_TICKET_ACCEPTANCE_ENV_CHARS = 4000;
/** C0 controls (NUL included) except newline, and DEL. */
const CONTROL_CHARS_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

/** Untrusted ticket text made safe for an env value: no control characters but newline, capped. */
export function envSafe(text: string, maxChars: number): string {
  return text.replace(CONTROL_CHARS_EXCEPT_NEWLINE, '').slice(0, maxChars);
}

/** Ticket title and acceptance for `npm run self-deploy`, which must not call Workbench itself. */
export function buildTicketEnv(ticket: RunTicketText): Record<string, string> {
  return {
    BULLPEN_TICKET_TITLE: envSafe(ticket.title, MAX_TICKET_TITLE_ENV_CHARS),
    BULLPEN_TICKET_ACCEPTANCE: envSafe(ticket.acceptance, MAX_TICKET_ACCEPTANCE_ENV_CHARS),
  };
}

/** Builds the coordinator's complete environment: an allowlist, nothing else inherited. */
export function buildRunEnv(input: RunEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    ...inheritedEnv(input.processEnv),
    HOME: input.coordHome,
    CLAUDE_CONFIG_DIR: join(input.coordHome, CLAUDE_CONFIG_DIR_NAME),
    ...buildClaudeAuthEnv(input.claudeAuth),
    // BULLPEN-62: the coordinator's own fetch/push is hardened too: helpers, hooks or fsmonitor another coordinator
    // planted in this clone never run with (or see) the token.
    ...(input.githubToken === undefined ? {} : buildHardenedGitAuthEnv(input.githubToken, input.worktreeDir)),
    ...(input.gitCredentialHelper === undefined ? {} : hardenedGitConfigEnv(input.gitCredentialHelper, input.worktreeDir)),
    ...buildGitIdentityEnv(input.gitIdentity),
    KEG_URL: input.kegUrl,
    KEG_TOKEN_FILE: input.kegTokenFile,
    KEG_AGENT: input.agent,
    BULLPEN_SELF_DEPLOY_FILE: input.selfDeployFile,
    WORKBENCH_TASK_ID: input.ticketId,
    BULLPEN_RESULT_FILE: input.resultFile,
    BULLPEN_MEMORY_PROJECT: input.memoryProjectDir,
    BULLPEN_MEMORY_SHARED: input.memorySharedDir,
  };
  if (input.reviewerAuthFile !== undefined) env[REVIEWER_AUTH_FILE_ENV] = input.reviewerAuthFile;
  return env;
}
