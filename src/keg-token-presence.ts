import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const KEG_TOKEN_VAULT_PREFIX = 'kv/projects/bullpen/keg-token-';

export type HasKegToken = (service: string) => Promise<boolean>;

/** Where Kevin creates the fleet Keg token by hand (a per-service `keg-token-<service>` beside it wins). */
export const KEG_FLEET_TOKEN_VAULT_PATH = `${KEG_TOKEN_VAULT_PREFIX}fleet`;

const FLEET_SECRET: SecretName = 'keg-token-fleet';

function isMissing(error: unknown): boolean {
  return error instanceof SecretError && error.code === 'vault_secret_missing';
}

export interface KegTokenResolver {
  /** Per-service token, else the fleet token; undefined only when both are missing. Other errors reject. */
  resolveKegToken: (service: string) => Promise<string | undefined>;
  /** Whether a token resolves. The value is discarded; nothing is cached. */
  hasKegToken: HasKegToken;
}

async function readIfPresent(getSecret: (name: SecretName) => Promise<string>, name: SecretName): Promise<string | undefined> {
  try {
    return await getSecret(name);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * Only a missing secret counts as absent: any other failure (outage, auth) is rethrown, so it never
 * looks like a missing or a present token. The metadata endpoint is not permitted by the vault
 * policy, so presence is a read whose value is dropped. Nothing is cached: a token Kevin just
 * created counts on the next check.
 */
export function createKegTokenResolver(getSecret: (name: SecretName) => Promise<string>): KegTokenResolver {
  const resolveKegToken = async (service: string): Promise<string | undefined> => {
    const perService = await readIfPresent(getSecret, `keg-token-${service}`);
    if (perService !== undefined) return perService;
    return readIfPresent(getSecret, FLEET_SECRET);
  };
  return { resolveKegToken, hasKegToken: async (service) => (await resolveKegToken(service)) !== undefined };
}

/** The services (deduplicated, in the given order) whose Keg token is missing. A check failure rejects. */
export async function missingKegServices(services: string[], hasKegToken: HasKegToken): Promise<string[]> {
  const missing: string[] = [];
  for (const service of [...new Set(services)]) {
    if (!(await hasKegToken(service))) missing.push(service);
  }
  return missing;
}
