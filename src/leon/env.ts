import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { realFsOps } from '../fs-ops.js';

const LEON_CONFIG_DIR_NAME = 'claude-leon';
/** Root-only: Leon's sessions and credentials must be unreadable by coordinators (uid coord). */
const LEON_CONFIG_DIR_MODE = 0o700;
/** Leon's TMPDIR, inside its root-only config dir, so its temp files are never in a shared /tmp. */
const LEON_TMP_DIR_NAME = 'tmp';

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

/** Creates (or re-secures) `<configDir>/tmp` at 0700; throws, touching nothing, if it is a symlink or not a directory. */
function prepareLeonTmpDir(configDir: string): string {
  const tmpDir = join(configDir, LEON_TMP_DIR_NAME);
  const kind = realFsOps.kind(tmpDir);
  if (kind === 'missing') realFsOps.mkdirNew(tmpDir, LEON_CONFIG_DIR_MODE);
  else if (kind !== 'directory') throw new Error(`refusing Leon TMPDIR ${tmpDir}: it is a ${kind}`);
  realFsOps.chmod(tmpDir, LEON_CONFIG_DIR_MODE);
  return tmpDir;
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
  const tmpDir = prepareLeonTmpDir(configDir);
  return {
    CLAUDE_CODE_OAUTH_TOKEN: input.oauthToken,
    PATH: requireEnvString(input.processEnv, 'PATH'),
    HOME: requireEnvString(input.processEnv, 'HOME'),
    CLAUDE_CONFIG_DIR: configDir,
    TMPDIR: tmpDir,
  };
}
