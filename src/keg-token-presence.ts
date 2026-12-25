import { isMintableBy, KEG_MINTER_NAME } from './clients/keg.js';
import type { KegServiceCatalog } from './clients/keg.js';
import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const MINTER_SECRET: SecretName = 'keg-minter-token';

export type HasKegToken = (service: string) => Promise<boolean>;

export const KEG_CATALOG_CACHE_MS = 60_000;

export interface KegCatalogSource {
  catalog: (minterToken: string) => Promise<KegServiceCatalog>;
  now?: () => number;
}

export interface KegTokenResolver {
  readServiceKegToken: (service: string) => Promise<string | undefined>;
  hasServiceKegToken: HasKegToken;
  hasDispatchKegToken: HasKegToken;
  readMinterToken: () => Promise<string | undefined>;
}

function isMissing(error: unknown): boolean {
  return error instanceof SecretError && error.code === 'vault_secret_missing';
}

export async function readIfPresent(getSecret: (name: SecretName) => Promise<string>, name: SecretName): Promise<string | undefined> {
  try {
    return await getSecret(name);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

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

export async function missingKegServices(services: string[], hasKegToken: HasKegToken): Promise<string[]> {
  const missing: string[] = [];
  for (const service of [...new Set(services)]) {
    if (!(await hasKegToken(service))) missing.push(service);
  }
  return missing;
}
