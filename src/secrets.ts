import type { SecretStoreHealth, SecretStoreState } from './secret-store-health.js';
import type { Redactor } from './store/redact.js';

export type SecretName =
  | 'telegram-bot-token'
  | 'claude-oauth-token'
  | 'github-token'
  /** The plan's Anthropic API credit (BULLPEN-159 tier 2): runs the subscription has no room for; may be absent. */
  | 'anthropic-overflow-key'
  /**
   * Anthropic Admin API key (BULLPEN-172, `sk-ant-admin...`): read-only use by the daily spend check against the usage
   * report. Held by the main process only, NEVER given to a coordinator; may be absent (the check is then off).
   */
  | 'anthropic-admin-key'
  /** OpenRouter key (BULLPEN-159 tier 3): last resort behind Kevin's /openrouter switch; may be absent. */
  | 'openrouter-overflow-key'
  /** Throwaway value Bullpen rotates weekly to prove its rotation path works (Task B11). */
  | 'rotation-canary'
  /** kgeng.dev CMS admin bearer secret: Leon's blog publishing only (Task B15); may be absent until SITE-31. */
  | 'kgeng-cms-admin-secret'
  /**
   * Mint-only Keg credential (subject bullpen): it can only mint short-lived per-service credentials
   * for services whose Keg catalog lists bullpen in `deployers`, and revoke them. Held by Bullpen's
   * supervisor code only and NEVER given to a coordinator: a run gets the credential minted for it.
   */
  | 'keg-minter-token'
  /**
   * Bullpen's Workbench bearer token (BENCH-85), scoped to the `bullpen-*` agents; may be absent while
   * Workbench auth is `off` or `warn`. Main process only (the Workbench client), NEVER given to a coordinator.
   */
  | 'workbench-token'
  /**
   * BULLPEN-220: Bullpen's approve-only Workbench token (boardroom_approve). Main process only: it approves Asks for
   * presses from Kevin's Telegram id and lists open Asks. NEVER given to a coordinator.
   */
  | 'workbench-approve-token'
  /**
   * BULLPEN-220: the Chief of Staff's own Workbench token (boardroom_write only). Main process only, NEVER given to a
   * coordinator.
   */
  | 'chief-of-staff-workbench-token'
  /** Bearer secret botkit presents on /internal/botkit/*, and nothing else; may be absent until Kevin stores it. */
  | 'botkit-api-token'
  /**
   * A project's own GitHub credential (projects.json `github_token_secret`, e.g. `github-token-infra`): given only to
   * that project's coordinators and used only for that project's git and GitHub calls, never another project's.
   */
  | `github-token-${string}`
  /**
   * Kevin's fine-grained token for the Keg CLI repo (BULLPEN_KEG_CLI_REPO, jonas-config) only, Contents read-only
   * (BULLPEN-63). The supervisor uses it, and only it, to clone and fetch the shared tool cache; NEVER given to a
   * coordinator. May be absent: the supervisor then falls back to github-token.
   */
  | 'github-keg-cli-token'
  | `keg-token-${string}`;

export type SecretErrorCode = 'vault_unavailable' | 'vault_auth_failed' | 'vault_secret_missing' | 'vault_cas_conflict' | 'vault_bad_response';

export class SecretError extends Error {
  readonly code: SecretErrorCode;
  readonly secretName: string;

  constructor(code: SecretErrorCode, secretName: string) {
    super(`secret ${secretName}: ${code}`);
    this.name = 'SecretError';
    this.code = code;
    this.secretName = secretName;
  }
}

export interface SecretReaderOptions {
  baoAddr: string;
  roleId: string;
  readSecretId: () => Promise<string>;
  fetch: typeof fetch;
  redactor: Redactor;
  /** Per-request timeout for login and read; default VAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Clock for the token's age and the store's last answer; default Date.now. */
  now?: () => number;
}

/** KV v2 metadata of one secret: when its current version was written, and that version. */
export interface SecretMetadata {
  updatedTime: string;
  version: number;
}

export interface SecretReader {
  getSecret(name: SecretName): Promise<string>;
  getSecretMetadata(name: SecretName): Promise<SecretMetadata>;
  /** Writes `value` as a new version only if the current version is `cas`; resolves to the new version. */
  putSecret(name: SecretName, value: string, cas: number): Promise<number>;
  /** BULLPEN-217: asks the store's health endpoint, with no login and no secret read. Never throws. */
  checkHealth(): Promise<SecretStoreHealth>;
}

const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const KV_PREFIX = '/v1/kv/data/projects/bullpen/';
const METADATA_PREFIX = '/v1/kv/metadata/projects/bullpen/';
/** `standbyok`: a standby node forwards requests, so it counts as up (200 instead of 429). */
const HEALTH_PATH = '/v1/sys/health?standbyok=true';
/** OpenBao's health answers for a store that cannot serve secrets. */
const HEALTH_NOT_INITIALIZED = 501;
const HEALTH_SEALED = 503;
const LOGIN_PATH = '/v1/auth/approle/login';
const HTTP_FORBIDDEN = 403;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;
/** OpenBao answers a check-and-set mismatch with 400 and this phrase in `errors`. */
const CAS_ERROR_PATTERN = /check-and-set/i;
const HTTP_SERVER_ERROR_MIN = 500;
const VAULT_TIMEOUT_MS = 15_000;
/**
 * Metadata reads and writes get a fresh login on 403 only when the cached token is at least this old.
 * A 403 there is usually a policy denial (for example before `rotate-bullpen` exists), which a new
 * login cannot fix; this caps those logins at one per hour instead of one per call.
 */
const STALE_TOKEN_MS = 60 * 60 * 1000;
const WHITESPACE_PATTERN = /\s+/g;

/**
 * Every SecretName today is a token, and no token contains whitespace. Removing it repairs a value
 * pasted with a trailing newline or a terminal line wrap (Claude Code rejects such a header outright).
 */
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
    } catch {
      throw new SecretError('vault_unavailable', name);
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
    if (response.status >= HTTP_SERVER_ERROR_MIN) throw new SecretError('vault_unavailable', name);
    const token = extractClientToken(response.body);
    if (response.status !== 200 || token === null) throw new SecretError('vault_auth_failed', name);
    clientToken = token;
    tokenIssuedAt = now();
    return token;
  }

  async function currentToken(name: string): Promise<string> {
    return clientToken ?? login(name);
  }

  /**
   * Sends once with the cached token and, on 403 (an expired token), once more after a fresh login.
   * With `relogin: 'when_stale'` the second attempt happens only if the token is STALE_TOKEN_MS old.
   */
  async function requestWithRelogin(
    name: string,
    path: string,
    init: { method: string; body?: string },
    relogin: 'always' | 'when_stale',
  ): Promise<VaultResponse> {
    const first = await send(name, path, { ...init, token: await currentToken(name) });
    if (first.status !== HTTP_FORBIDDEN) return first;
    const tokenIsFresh = now() - tokenIssuedAt < STALE_TOKEN_MS;
    if (relogin === 'when_stale' && tokenIsFresh) throw new SecretError('vault_auth_failed', name);
    const second = await send(name, path, { ...init, token: await login(name) });
    if (second.status === HTTP_FORBIDDEN) throw new SecretError('vault_auth_failed', name);
    return second;
  }

  function requireOk(name: string, response: VaultResponse): void {
    if (response.status === HTTP_NOT_FOUND) throw new SecretError('vault_secret_missing', name);
    if (response.status === HTTP_UNAUTHORIZED) throw new SecretError('vault_auth_failed', name);
    if (response.status !== 200) throw new SecretError('vault_unavailable', name);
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

  async function readSecretRetryingOnce(name: SecretName): Promise<string> {
    try {
      return await readSecretOnce(name);
    } catch (error) {
      if (!(error instanceof SecretError && error.code === 'vault_unavailable')) throw error;
      return readSecretOnce(name);
    }
  }

  /** Factory slowdown fix: one transient vault_unavailable (timeout, 5xx, dropped login) gets one more attempt. */
  async function getSecret(name: SecretName): Promise<string> {
    requireValidName(name);
    const raw = await readSecretRetryingOnce(name);
    const value = normalizeToken(raw);
    options.redactor.register(raw);
    options.redactor.register(value);
    return value;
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
    // Registered first, so no later log line, event or error can carry the value unredacted.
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

  return { getSecret, getSecretMetadata, putSecret, checkHealth };
}
