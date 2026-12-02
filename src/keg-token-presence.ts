import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const KEG_TOKEN_VAULT_PREFIX = 'kv/projects/bullpen/keg-token-';

export type HasKegToken = (service: string) => Promise<boolean>;

/** Where Kevin creates a service's Keg token by hand. */
export function kegTokenVaultPath(service: string): string {
  return `${KEG_TOKEN_VAULT_PREFIX}${service}`;
}

/**
 * A presence check for `keg-token-<service>`. It reads the secret and discards the value, because
 * the metadata endpoint is not permitted by the vault policy. Only a missing secret is `false`:
 * any other failure (outage, auth) is rethrown, so it never looks like a missing or a present
 * token. Nothing is cached: a token Kevin just created counts on the next check.
 */
export function createHasKegToken(getSecret: (name: SecretName) => Promise<string>): HasKegToken {
  return async (service) => {
    try {
      await getSecret(`keg-token-${service}`);
      return true;
    } catch (error) {
      if (error instanceof SecretError && error.code === 'vault_secret_missing') return false;
      throw error;
    }
  };
}

/** The services (deduplicated, in the given order) whose Keg token is missing. A check failure rejects. */
export async function missingKegServices(services: string[], hasKegToken: HasKegToken): Promise<string[]> {
  const missing: string[] = [];
  for (const service of [...new Set(services)]) {
    if (!(await hasKegToken(service))) missing.push(service);
  }
  return missing;
}
