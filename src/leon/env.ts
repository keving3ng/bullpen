import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { realFsOps } from '../fs-ops.js';

const LEON_CONFIG_DIR_NAME = 'claude-leon';
const LEON_CONFIG_DIR_MODE = 0o700;
const LEON_TMP_DIR_NAME = 'tmp';

export interface LeonEnvInput {
  oauthToken: string;
  processEnv: NodeJS.ProcessEnv;
  dataDir: string;
}

function requireEnvString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set in the environment`);
  return value;
}

function prepareLeonTmpDir(configDir: string): string {
  const tmpDir = join(configDir, LEON_TMP_DIR_NAME);
  const kind = realFsOps.kind(tmpDir);
  if (kind === 'missing') realFsOps.mkdirNew(tmpDir, LEON_CONFIG_DIR_MODE);
  else if (kind !== 'directory') throw new Error(`refusing Leon TMPDIR ${tmpDir}: it is a ${kind}`);
  realFsOps.chmod(tmpDir, LEON_CONFIG_DIR_MODE);
  return tmpDir;
}

export function prepareLeonEnv(input: LeonEnvInput): Record<string, string> {
  const configDir = join(input.dataDir, LEON_CONFIG_DIR_NAME);
  mkdirSync(configDir, { recursive: true, mode: LEON_CONFIG_DIR_MODE });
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
