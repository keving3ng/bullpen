import type { Redactor } from './store/redact.js';

export type SecretName =
  | 'telegram-bot-token'
  | 'claude-oauth-token'
  | 'github-token'
  /** Pay-as-you-go API key for urgent directives while the subscription is paused (Task B5); may be absent. */
  | 'anthropic-overflow-key'
  | `keg-token-${string}`;

export type SecretErrorCode = 'vault_unavailable' | 'vault_auth_failed' | 'vault_secret_missing';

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
}

export interface SecretReader {
  getSecret(name: SecretName): Promise<string>;
}

const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const KV_PREFIX = '/v1/kv/data/projects/bullpen/';
const LOGIN_PATH = '/v1/auth/approle/login';
const HTTP_FORBIDDEN = 403;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR_MIN = 500;
const VAULT_TIMEOUT_MS = 15_000;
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

function extractSecretValue(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body['data']) || !isRecord(body['data']['data'])) return null;
  const value = body['data']['data']['value'];
  return typeof value === 'string' ? value : null;
}

export function createSecretReader(options: SecretReaderOptions): SecretReader {
  const baoAddr = options.baoAddr.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? VAULT_TIMEOUT_MS;
  let clientToken: string | null = null;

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
    return token;
  }

  async function currentToken(name: string): Promise<string> {
    return clientToken ?? login(name);
  }

  async function readOnce(name: string, token: string): Promise<VaultResponse> {
    return send(name, `${KV_PREFIX}${name}`, { method: 'GET', token });
  }

  async function readWithRelogin(name: string): Promise<VaultResponse> {
    const first = await readOnce(name, await currentToken(name));
    if (first.status !== HTTP_FORBIDDEN) return first;
    const second = await readOnce(name, await login(name));
    if (second.status === HTTP_FORBIDDEN) throw new SecretError('vault_auth_failed', name);
    return second;
  }

  function valueFrom(name: string, response: VaultResponse): string {
    if (response.status === HTTP_NOT_FOUND) throw new SecretError('vault_secret_missing', name);
    if (response.status === HTTP_UNAUTHORIZED) throw new SecretError('vault_auth_failed', name);
    if (response.status !== 200) throw new SecretError('vault_unavailable', name);
    const value = extractSecretValue(response.body);
    if (value === null) throw new SecretError('vault_secret_missing', name);
    return value;
  }

  async function getSecret(name: SecretName): Promise<string> {
    if (!SECRET_NAME_PATTERN.test(name)) {
      throw new SecretError('vault_secret_missing', name);
    }
    const raw = valueFrom(name, await readWithRelogin(name));
    const value = normalizeToken(raw);
    options.redactor.register(raw);
    options.redactor.register(value);
    return value;
  }

  return { getSecret };
}
