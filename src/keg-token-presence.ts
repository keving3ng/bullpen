import { isMintableBy, KEG_MINTER_NAME } from './clients/keg.js';
import type { KegServiceCatalog } from './clients/keg.js';
import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const VAULT_PREFIX = 'kv/projects/bullpen/';
const MINTER_SECRET: SecretName = 'keg-minter-token';

export type HasKegToken = (service: string) => Promise<boolean>;

/** Where Kevin creates a project's Keg token by hand (`<service>` stands for its keg_service). */
export const KEG_SERVICE_TOKEN_VAULT_PATH = `${VAULT_PREFIX}keg-token-<service>`;
/** Where the mint-only Keg credential lives (see SecretName 'keg-minter-token'). */
export const KEG_MINTER_TOKEN_VAULT_PATH = `${VAULT_PREFIX}${MINTER_SECRET}`;
/** The longest a fetched Keg service catalog is trusted for dispatch presence. */
export const KEG_CATALOG_CACHE_MS = 60_000;

export interface KegCatalogSource {
  /** The Keg service catalog, fetched with the minter token (shared discovery). */
  catalog: (minterToken: string) => Promise<KegServiceCatalog>;
  /** Clock for the catalog cache; default Date.now. */
  now?: () => number;
}

export interface KegTokenResolver {
  /** The per-service token only; undefined when it is missing. Other errors reject. */
  readServiceKegToken: (service: string) => Promise<string | undefined>;
  /** Whether the per-service token exists (status reads need it). Value discarded. */
  hasServiceKegToken: HasKegToken;
  /**
   * Whether a dispatch for the service can get a Keg credential: the per-service token exists, or
   * the minter token exists and the service opted Bullpen in (Keg catalog `deployers`). Never mints.
   */
  hasDispatchKegToken: HasKegToken;
  /** The mint-only token; undefined when it is missing. Supervisor code only, never a coordinator. */
  readMinterToken: () => Promise<string | undefined>;
}

function isMissing(error: unknown): boolean {
  return error instanceof SecretError && error.code === 'vault_secret_missing';
}

async function readIfPresent(getSecret: (name: SecretName) => Promise<string>, name: SecretName): Promise<string | undefined> {
  try {
    return await getSecret(name);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Caches a successful catalog fetch for KEG_CATALOG_CACHE_MS; a failure is never cached. */
function cachedCatalog(source: KegCatalogSource): (minterToken: string) => Promise<KegServiceCatalog> {
  const now = source.now ?? Date.now;
  let cached: { catalog: KegServiceCatalog; fetchedAt: number } | undefined;
  return async (minterToken) => {
    if (cached !== undefined && now() - cached.fetchedAt < KEG_CATALOG_CACHE_MS) return cached.catalog;
    const catalog = await source.catalog(minterToken);
    cached = { catalog, fetchedAt: now() };
    return catalog;
  };
}

/**
 * Only a missing secret counts as absent: any other failure (outage, auth, Keg unreachable) is
 * rethrown, so it never looks like a missing or a present token. The metadata endpoint is not
 * permitted by the vault policy, so presence is a read whose value is dropped. Secrets are never
 * cached: a token Kevin just created counts on the next check. Without a catalog source the minter
 * path never counts as present.
 */
export function createKegTokenResolver(getSecret: (name: SecretName) => Promise<string>, catalogSource?: KegCatalogSource): KegTokenResolver {
  const catalog = catalogSource === undefined ? undefined : cachedCatalog(catalogSource);
  const readServiceKegToken = (service: string): Promise<string | undefined> => readIfPresent(getSecret, `keg-token-${service}`);
  const readMinterToken = (): Promise<string | undefined> => readIfPresent(getSecret, MINTER_SECRET);
  const hasServiceKegToken = async (service: string): Promise<boolean> => (await readServiceKegToken(service)) !== undefined;
  const isMintable = async (service: string): Promise<boolean> => {
    if (catalog === undefined) return false;
    const minterToken = await readMinterToken();
    if (minterToken === undefined) return false;
    return isMintableBy(service, await catalog(minterToken), KEG_MINTER_NAME);
  };
  return {
    readServiceKegToken,
    hasServiceKegToken,
    hasDispatchKegToken: async (service) => (await hasServiceKegToken(service)) || isMintable(service),
    readMinterToken,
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
