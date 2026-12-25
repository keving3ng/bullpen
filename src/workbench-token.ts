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
