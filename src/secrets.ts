import type { SecretStoreHealth, SecretStoreState } from './secret-store-health.js';
import type { Redactor } from './store/redact.js';

export type SecretName =
  | 'telegram-bot-token'
  | 'claude-oauth-token'
  | 'github-token'
  | 'anthropic-overflow-key'
  | 'anthropic-admin-key'
  | 'openrouter-overflow-key'
  | 'rotation-canary'
  | 'kgeng-cms-admin-secret'
  | 'keg-minter-token'
  | 'agent-launcher-token'
  | 'agent-launcher-token-beckwith'
  | 'claude-oauth-token-beckwith'
  | 'workbench-token'
  | 'workbench-approve-token'
  | 'workbench-question-token'
  | 'bullpen-release-workbench-token'
  | 'chief-of-staff-workbench-token'
  | 'botkit-api-token'
  | `github-token-${string}`
  | 'github-keg-cli-token'
  | `keg-token-${string}`;

export type SecretErrorCode = 'vault_unavailable' | 'vault_auth_failed' | 'vault_secret_missing' | 'vault_cas_conflict' | 'vault_bad_response';

export type SecretFailureKind = 'timeout' | 'network' | `http_${number}`;

export class SecretError extends Error {
  readonly code: SecretErrorCode;
  readonly secretName: string;
  readonly failureKind: SecretFailureKind | undefined;

  constructor(code: SecretErrorCode, secretName: string, failureKind?: SecretFailureKind) {
    super(`secret ${secretName}: ${code}`);
    this.name = 'SecretError';
    this.code = code;
    this.secretName = secretName;
    this.failureKind = failureKind;
  }
}

export interface SecretReaderOptions {
  baoAddr: string;
  roleId: string;
  readSecretId: () => Promise<string>;
  fetch: typeof fetch;
  redactor: Redactor;
  timeoutMs?: number;
  now?: () => number;
}

export interface SecretMetadata {
  updatedTime: string;
  version: number;
}

export interface SecretReader {
  getSecret(name: SecretName): Promise<string>;
  getSecretMetadata(name: SecretName): Promise<SecretMetadata>;
  putSecret(name: SecretName, value: string, cas: number): Promise<number>;
  checkHealth(): Promise<SecretStoreHealth>;
  getReviewerKey(): Promise<string>;
}

const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const KV_PREFIX = '/v1/kv/data/projects/bullpen/';
const METADATA_PREFIX = '/v1/kv/metadata/projects/bullpen/';
const REVIEWER_KEY_PATH = '/v1/kv/data/infra/keg-reviewer/key';
const REVIEWER_KEY_NAME = 'keg-reviewer-key';
const HEALTH_PATH = '/v1/sys/health?standbyok=true';
const HEALTH_NOT_INITIALIZED = 501;
const HEALTH_SEALED = 503;
const LOGIN_PATH = '/v1/auth/approle/login';
const HTTP_FORBIDDEN = 403;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;
const CAS_ERROR_PATTERN = /check-and-set/i;
const HTTP_SERVER_ERROR_MIN = 500;
const VAULT_TIMEOUT_MS = 15_000;
const STALE_TOKEN_MS = 60 * 60 * 1000;
const WHITESPACE_PATTERN = /\s+/g;

function normalizeToken(value: string): string {
  return value.replace(WHITESPACE_PATTERN, '');
}

interface VaultResponse {
  status: number;
  body: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractClientToken(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body['auth'])) return null;
  const token = body['auth']['client_token'];
  return typeof token === 'string' && token.length > 0 ? token : null;
}

function extractMetadata(body: unknown): SecretMetadata | null {
  if (!isRecord(body) || !isRecord(body['data'])) return null;
  const updatedTime = body['data']['updated_time'];
  const version = body['data']['current_version'];
  if (typeof updatedTime !== 'string' || typeof version !== 'number') return null;
  return { updatedTime, version };
}

function extractWrittenVersion(body: unknown): number | null {
  if (!isRecord(body) || !isRecord(body['data'])) return null;
  const version = body['data']['version'];
  return typeof version === 'number' ? version : null;
}

function isCasConflict(response: VaultResponse): boolean {
  if (response.status !== HTTP_BAD_REQUEST || !isRecord(response.body)) return false;
  const errors = response.body['errors'];
  return Array.isArray(errors) && errors.some((error) => typeof error === 'string' && CAS_ERROR_PATTERN.test(error));
}

function extractSecretValue(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body['data']) || !isRecord(body['data']['data'])) return null;
  const value = body['data']['data']['value'];
  return typeof value === 'string' ? value : null;
}

function storeStateOf(status: number): SecretStoreState {
  if (status === 200) return 'up';
  if (status === HEALTH_SEALED) return 'sealed';
  return status === HEALTH_NOT_INITIALIZED ? 'not_initialized' : 'error';
}

export function createSecretReader(options: SecretReaderOptions): SecretReader {
  const baoAddr = options.baoAddr.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? VAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let clientToken: string | null = null;
  let tokenIssuedAt = 0;
  let lastReachedAt: number | null = null;

  async function send(
    name: string,
    path: string,
    init: { method: string; token?: string; body?: string },
  ): Promise<VaultResponse> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init.token !== undefined) headers['X-Vault-Token'] = init.token;
    try {
      const response = await options.fetch(`${baoAddr}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body: unknown = await response.json().catch(() => null);
      if (response.status < HTTP_SERVER_ERROR_MIN) lastReachedAt = now();
      return { status: response.status, body };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new SecretError('vault_unavailable', name, timedOut ? 'timeout' : 'network');
    }
  }

  async function login(name: string): Promise<string> {
    let secretId: string;
    try {
      secretId = await options.readSecretId();
    } catch {
      throw new SecretError('vault_auth_failed', name);
    }
    const body = JSON.stringify({ role_id: options.roleId, secret_id: secretId });
    const response = await send(name, LOGIN_PATH, { method: 'POST', body });
    if (response.status >= HTTP_SERVER_ERROR_MIN) throw new SecretError('vault_unavailable', name, `http_${response.status}`);
    const token = extractClientToken(response.body);
    if (response.status !== 200 || token === null) throw new SecretError('vault_auth_failed', name);
    clientToken = token;
    tokenIssuedAt = now();
    return token;
  }

  async function currentToken(name: string): Promise<string> {
    return clientToken ?? login(name);
  }

  async function requestWithRelogin(
    name: string,
    path: string,
    init: { method: string; body?: string },
    relogin: 'always' | 'when_stale',
  ): Promise<VaultResponse> {
    const first = await send(name, path, { ...init, token: await currentToken(name) });
    if (first.status !== HTTP_FORBIDDEN) return first;
    const tokenIsFresh = now() - tokenIssuedAt < STALE_TOKEN_MS;
    if (relogin === 'when_stale' && tokenIsFresh) throw new SecretError('vault_auth_failed', name, `http_${first.status}`);
    const second = await send(name, path, { ...init, token: await login(name) });
    if (second.status === HTTP_FORBIDDEN) throw new SecretError('vault_auth_failed', name, `http_${second.status}`);
    return second;
  }

  function requireOk(name: string, response: VaultResponse): void {
    if (response.status === HTTP_NOT_FOUND) throw new SecretError('vault_secret_missing', name);
    if (response.status === HTTP_UNAUTHORIZED) throw new SecretError('vault_auth_failed', name);
    if (response.status !== 200) throw new SecretError('vault_unavailable', name, `http_${response.status}`);
  }

  function requireValidName(name: string): void {
    if (!SECRET_NAME_PATTERN.test(name)) throw new SecretError('vault_secret_missing', name);
  }

  function valueFrom(name: string, response: VaultResponse): string {
    requireOk(name, response);
    const value = extractSecretValue(response.body);
    if (value === null) throw new SecretError('vault_secret_missing', name);
    return value;
  }

  async function readSecretOnce(name: SecretName): Promise<string> {
    return valueFrom(name, await requestWithRelogin(name, `${KV_PREFIX}${name}`, { method: 'GET' }, 'always'));
  }

  async function retryingOnce(read: () => Promise<string>): Promise<string> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof SecretError && error.code === 'vault_unavailable')) throw error;
      return read();
    }
  }

  async function getSecret(name: SecretName): Promise<string> {
    requireValidName(name);
    const raw = await retryingOnce(() => readSecretOnce(name));
    const value = normalizeToken(raw);
    options.redactor.register(raw);
    options.redactor.register(value);
    return value;
  }

  async function readReviewerKeyOnce(): Promise<string> {
    return valueFrom(REVIEWER_KEY_NAME, await requestWithRelogin(REVIEWER_KEY_NAME, REVIEWER_KEY_PATH, { method: 'GET' }, 'when_stale'));
  }

  async function getReviewerKey(): Promise<string> {
    const key = await retryingOnce(readReviewerKeyOnce);
    if (key === '') throw new SecretError('vault_secret_missing', REVIEWER_KEY_NAME);
    options.redactor.register(key);
    return key;
  }

  async function getSecretMetadata(name: SecretName): Promise<SecretMetadata> {
    requireValidName(name);
    const response = await requestWithRelogin(name, `${METADATA_PREFIX}${name}`, { method: 'GET' }, 'when_stale');
    requireOk(name, response);
    const metadata = extractMetadata(response.body);
    if (metadata === null) throw new SecretError('vault_bad_response', name);
    return metadata;
  }

  async function putSecret(name: SecretName, value: string, cas: number): Promise<number> {
    options.redactor.register(value);
    requireValidName(name);
    const body = JSON.stringify({ options: { cas }, data: { value } });
    const response = await requestWithRelogin(name, `${KV_PREFIX}${name}`, { method: 'POST', body }, 'when_stale');
    if (isCasConflict(response)) throw new SecretError('vault_cas_conflict', name);
    requireOk(name, response);
    const version = extractWrittenVersion(response.body);
    if (version === null) throw new SecretError('vault_bad_response', name);
    return version;
  }

  async function healthState(): Promise<SecretStoreState> {
    try {
      const response = await options.fetch(`${baoAddr}${HEALTH_PATH}`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel().catch(() => undefined);
      return storeStateOf(response.status);
    } catch {
      return 'no_answer';
    }
  }

  async function checkHealth(): Promise<SecretStoreHealth> {
    const state = await healthState();
    const checkedAt = now();
    if (state === 'up') lastReachedAt = checkedAt;
    return {
      reachable: state === 'up',
      state,
      checkedAt: new Date(checkedAt).toISOString(),
      lastReachedAt: lastReachedAt === null ? null : new Date(lastReachedAt).toISOString(),
    };
  }

  return { getSecret, getSecretMetadata, putSecret, checkHealth, getReviewerKey };
}
