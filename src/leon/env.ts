import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { realFsOps } from '../fs-ops.js';

const LEON_CONFIG_DIR_NAME = 'claude-leon';
/** Root-only: Leon's sessions and credentials must be unreadable by coordinators (uid coord). */
const LEON_CONFIG_DIR_MODE = 0o700;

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
 * resumable sessions survive container restarts; the directory is created here and forced to
 * mode 0700 (also when it already exists with a looser mode).
 */
export function prepareLeonEnv(input: LeonEnvInput): Record<string, string> {
  const configDir = join(input.dataDir, LEON_CONFIG_DIR_NAME);
  mkdirSync(configDir, { recursive: true, mode: LEON_CONFIG_DIR_MODE });
  // O_NOFOLLOW chmod: a symlink at the config dir path throws instead of changing its target.
  realFsOps.chmod(configDir, LEON_CONFIG_DIR_MODE);
  return {
    CLAUDE_CODE_OAUTH_TOKEN: input.oauthToken,
    PATH: requireEnvString(input.processEnv, 'PATH'),
    HOME: requireEnvString(input.processEnv, 'HOME'),
    CLAUDE_CONFIG_DIR: configDir,
  };
}
