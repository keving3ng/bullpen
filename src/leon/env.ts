import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const LEON_CONFIG_DIR_NAME = 'claude-leon';

export interface LeonEnvInput {
  oauthToken: string;
  /** Source of PATH and HOME; nothing else is passed through. */
  processEnv: NodeJS.ProcessEnv;
  dataDir: string;
}

function requireEnvString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set in the environment`);
  return value;
}

/**
 * Leon's complete Claude Code environment. CLAUDE_CONFIG_DIR lives on the data volume so
 * resumable sessions survive container restarts; the directory is created here.
 */
export function prepareLeonEnv(input: LeonEnvInput): Record<string, string> {
  const configDir = join(input.dataDir, LEON_CONFIG_DIR_NAME);
  mkdirSync(configDir, { recursive: true });
  return {
    CLAUDE_CODE_OAUTH_TOKEN: input.oauthToken,
    PATH: requireEnvString(input.processEnv, 'PATH'),
    HOME: requireEnvString(input.processEnv, 'HOME'),
    CLAUDE_CONFIG_DIR: configDir,
  };
}
