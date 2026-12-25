import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const WORKBENCH_TOKEN_SECRET: SecretName = 'workbench-token';
export const WORKBENCH_TOKEN_VAULT_PATH = `kv/projects/bullpen/${WORKBENCH_TOKEN_SECRET}`;

export interface WorkbenchTokenWarning {
  stage: 'workbench_token';
  code: string;
  message: string;
}

export async function loadWorkbenchToken(
  getSecret: (name: SecretName) => Promise<string>,
  warn: (warning: WorkbenchTokenWarning) => void,
): Promise<string | undefined> {
  let code: string;
  try {
    const value = await getSecret(WORKBENCH_TOKEN_SECRET);
    if (value !== '') return value;
    code = 'vault_secret_empty';
  } catch (error) {
    code = error instanceof SecretError ? error.code : 'vault_unavailable';
  }
  warn({
    stage: 'workbench_token',
    code,
    message: `${WORKBENCH_TOKEN_VAULT_PATH} not read (${code}): Workbench requests go without an Authorization header`,
  });
  return undefined;
}

const RELEASE_TOKEN_SECRET: SecretName = 'bullpen-release-workbench-token';

export async function readReleaseToken(
  getSecret: (name: SecretName) => Promise<string>,
  shared: string | undefined,
  warn: (warning: WorkbenchTokenWarning) => void,
): Promise<string | undefined> {
  try {
    const value = await getSecret(RELEASE_TOKEN_SECRET);
    return value === '' ? shared : value;
  } catch (error) {
    const code = error instanceof SecretError ? error.code : 'vault_unavailable';
    if (code !== 'vault_secret_missing') {
      warn({ stage: 'workbench_token', code, message: `kv/projects/bullpen/${RELEASE_TOKEN_SECRET} not read (${code}): the live release is recorded with the shared token` });
    }
    return shared;
  }
}
