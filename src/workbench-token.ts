import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const WORKBENCH_TOKEN_SECRET: SecretName = 'workbench-token';
/** Where Bullpen's Workbench token is stored in the secret store (field `value`). */
export const WORKBENCH_TOKEN_VAULT_PATH = `kv/projects/bullpen/${WORKBENCH_TOKEN_SECRET}`;

/** What the startup warn event says; never carries the value. */
export interface WorkbenchTokenWarning {
  stage: 'workbench_token';
  code: string;
  message: string;
}

/**
 * Reads Bullpen's Workbench token once at startup (getSecret registers the value with the redactor).
 * Any failure, an absent secret included, is not fatal while Workbench auth is `off`/`warn`: it resolves
 * undefined (requests go without an Authorization header) and calls `warn` exactly once.
 */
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
