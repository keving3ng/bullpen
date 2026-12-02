import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const KEG_TOKEN_VAULT_PREFIX = 'kv/projects/bullpen/keg-token-';

export type HasKegToken = (service: string) => Promise<boolean>;

/** Where Kevin creates a project's Keg token by hand (`<service>` stands for its keg_service). */
export const KEG_SERVICE_TOKEN_VAULT_PATH = `${KEG_TOKEN_VAULT_PREFIX}<service>`;

const FLEET_SECRET: SecretName = 'keg-token-fleet';

function isMissing(error: unknown): boolean {
  return error instanceof SecretError && error.code === 'vault_secret_missing';
}

export interface KegTokenResolver {
  /**
   * Per-service token, else the fleet token; undefined only when both are missing. Other errors reject.
   * For Bullpen's own in-process Keg client (status reads) ONLY: never for anything a coordinator sees.
   */
  resolveKegToken: (service: string) => Promise<string | undefined>;
  /**
   * The per-service token only; undefined when it is missing. This is the coordinator path: the fleet
   * token is shared across services, so a coordinator holding it could deploy other projects' services.
   */
  readServiceKegToken: (service: string) => Promise<string | undefined>;
  /** Whether the per-service token exists, i.e. whether a dispatch for the service can start. Value discarded. */
  hasServiceKegToken: HasKegToken;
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
  const readServiceKegToken = (service: string): Promise<string | undefined> => readIfPresent(getSecret, `keg-token-${service}`);
  const resolveKegToken = async (service: string): Promise<string | undefined> => {
    const perService = await readServiceKegToken(service);
    if (perService !== undefined) return perService;
    return readIfPresent(getSecret, FLEET_SECRET);
  };
  return {
    resolveKegToken,
    readServiceKegToken,
    hasServiceKegToken: async (service) => (await readServiceKegToken(service)) !== undefined,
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
