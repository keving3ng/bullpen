import { parseQuietRestarts, parseSelfDeployList, SELF_DEPLOYS_LIST_LIMIT, SELF_DEPLOYS_LIST_PATH } from './keg-self-deploys.js';
import type { KegSelfDeployRow, QuietRestart } from './keg-self-deploys.js';
import { isRecord } from '../errors.js';

export interface KegServiceStatus {
  service: string;
  healthy: boolean;
  detail: Record<string, unknown>;
}

export interface KegClientOptions {
  baseUrl: string;
  agent: string;
  getToken: (service: string) => Promise<string>;
  fetch: typeof fetch;
}

export interface KegClient {
  serviceStatus(service: string): Promise<KegServiceStatus>;
}

export interface KegMinterClientOptions {
  baseUrl: string;
  agent: string;
  fetch: typeof fetch;
}

export interface KegMintRequest {
  service: string;
  subject: string;
  ttlSeconds: number;
  workbenchTaskId?: string;
}

export interface MintedKegCredential {
  token: string;
  id: string;
  expires: number;
}

export interface RepoToken {
  token: string;
  expiresAt: Date;
}

export type KegServiceCatalog = Record<string, Record<string, unknown>>;

export interface KegMinterClient {
  mintCredential(request: KegMintRequest, minterToken: string): Promise<MintedKegCredential>;
  revokeCredential(id: string, minterToken: string): Promise<void>;
  mintRepoToken(project: string, minterToken: string): Promise<RepoToken>;
  serviceCatalog(minterToken: string): Promise<KegServiceCatalog>;
  listSelfDeploys(sinceIso: string, minterToken: string): Promise<KegSelfDeployRow[]>;
  releaseBranchPrefix(minterToken: string): Promise<string | undefined>;
  listQuietRestarts(minterToken: string): Promise<QuietRestart[]>;
}

export class KegError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'KegError';
    this.status = status;
    this.code = code;
  }
}

export const KEG_MINTER_NAME = 'bullpen';
const PROTECTED_MINT_SERVICES: readonly string[] = ['keg-config', 'workbench'];

const REQUEST_TIMEOUT_MS = 15_000;
const STATUS_UNREACHABLE = 0;
const STATUS_BAD_RESPONSE = 502;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const RUNNING_STATE = 'running';
const SELF_DEPLOY_GATED_MODE = 'gated';
const MINTED_ID_PATTERN = /^[a-f0-9]{64}$/;
const MINTED_CREDENTIALS_PATH = '/api/minted-credentials';
const RUN_REPO_TOKENS_PATH = '/api/run-repo-tokens';
const CONTEXT_PATH = '/api/context';
const NOT_PERMITTED_CODES: readonly string[] = ['minter_not_permitted', 'protected_service'];
const UNREGISTERED_CODE = 'registration_required';

type JsonRecord = Record<string, unknown>;

export type MintFailureKind = 'not_permitted' | 'unsupported' | 'unavailable';

function isHealthy(detail: JsonRecord): boolean {
  const observed = detail['observed'];
  if (!isRecord(observed)) return false;
  return observed['state'] === RUNNING_STATE;
}

export function classifyMintFailure(error: unknown): MintFailureKind {
  if (!(error instanceof KegError)) return 'unavailable';
  if (error.status === HTTP_FORBIDDEN && error.code !== undefined && NOT_PERMITTED_CODES.includes(error.code)) return 'not_permitted';
  if (error.status === HTTP_NOT_FOUND && error.code === UNREGISTERED_CODE) return 'not_permitted';
  if (error.status === HTTP_NOT_FOUND && error.code === undefined) return 'unsupported';
  return 'unavailable';
}

export type MintProvenanceCode = 'provenance_required' | 'provenance_unavailable' | 'provenance_mismatch';

const PROVENANCE_CODES: readonly MintProvenanceCode[] = ['provenance_required', 'provenance_unavailable', 'provenance_mismatch'];
const PROVENANCE_STATUS: Record<MintProvenanceCode, number> = {
  provenance_required: 400,
  provenance_unavailable: 409,
  provenance_mismatch: 403,
};

export function mintProvenanceCode(error: unknown): MintProvenanceCode | undefined {
  if (!(error instanceof KegError) || error.code === undefined) return undefined;
  const code = PROVENANCE_CODES.find((candidate) => candidate === error.code);
  if (code === undefined || error.status !== PROVENANCE_STATUS[code]) return undefined;
  return code;
}

export function isAlreadyRevoked(error: unknown): boolean {
  return error instanceof KegError && error.status === HTTP_NOT_FOUND;
}

function hasGatedSelfDeploy(config: JsonRecord): boolean {
  const selfDeploy = config['self_deploy'];
  return isRecord(selfDeploy) && selfDeploy['mode'] === SELF_DEPLOY_GATED_MODE;
}

export function isMintableBy(service: string, catalog: KegServiceCatalog, minter: string): boolean {
  if (PROTECTED_MINT_SERVICES.includes(service)) return false;
  const config = catalog[service];
  if (config === undefined) return false;
  if (service === minter && !hasGatedSelfDeploy(config)) return false;
  const deployers = config['deployers'];
  return Array.isArray(deployers) && deployers.includes(minter);
}

function errorFrom(payload: unknown, status: number): KegError {
  const message = isRecord(payload) && typeof payload['error'] === 'string' ? payload['error'] : `keg HTTP ${status}`;
  const code = isRecord(payload) && typeof payload['code'] === 'string' ? payload['code'] : undefined;
  return new KegError(message, status, code);
}

function parseMinted(payload: unknown): MintedKegCredential {
  if (!isRecord(payload)) throw new KegError('keg returned a non-object minted credential', STATUS_BAD_RESPONSE);
  const { token, id, expires } = payload;
  if (typeof token !== 'string' || token === '' || typeof id !== 'string' || !MINTED_ID_PATTERN.test(id) || typeof expires !== 'number') {
    throw new KegError('keg returned a malformed minted credential', STATUS_BAD_RESPONSE);
  }
  return { token, id, expires };
}

function parseRepoToken(payload: unknown): RepoToken {
  const { token, expires_at: expiry } = isRecord(payload) ? payload : {};
  const expiresAt = new Date(typeof expiry === 'string' ? expiry : Number.NaN);
  if (typeof token !== 'string' || token === '' || Number.isNaN(expiresAt.getTime())) {
    throw new KegError('keg returned a malformed repo token', STATUS_BAD_RESPONSE);
  }
  return { token, expiresAt };
}

function parseCatalog(payload: unknown): KegServiceCatalog {
  const services = isRecord(payload) ? payload['services'] : undefined;
  if (!isRecord(services)) throw new KegError('keg context has no services map', STATUS_BAD_RESPONSE);
  const catalog: KegServiceCatalog = {};
  for (const [name, config] of Object.entries(services)) {
    if (isRecord(config)) catalog[name] = config;
  }
  return catalog;
}

export interface KegRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  token: string;
  body?: JsonRecord;
}

export function createKegRequester(baseUrl: string, agent: string, fetchFn: typeof fetch): (request: KegRequest) => Promise<unknown> {
  const root = baseUrl.replace(/\/+$/, '');
  return async (request) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${request.token}`, 'X-Agent': agent };
    if (request.body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetchFn(`${root}${request.path}`, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new KegError(`keg unreachable: ${request.method} ${request.path}: ${detail}`, STATUS_UNREACHABLE);
    }
    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) throw errorFrom(payload, response.status);
    return payload;
  };
}

export function createKegClient(opts: KegClientOptions): KegClient {
  const send = createKegRequester(opts.baseUrl, opts.agent, opts.fetch);
  return {
    async serviceStatus(service) {
      const token = await opts.getToken(service);
      const payload = await send({ method: 'GET', path: `/api/services/${encodeURIComponent(service)}`, token });
      if (!isRecord(payload)) throw new KegError('keg returned a non-object service status', STATUS_BAD_RESPONSE);
      return { service, healthy: isHealthy(payload), detail: payload };
    },
  };
}

export function createKegMinterClient(opts: KegMinterClientOptions): KegMinterClient {
  const send = createKegRequester(opts.baseUrl, opts.agent, opts.fetch);
  return {
    async mintCredential(request, minterToken) {
      const body: JsonRecord = { service: request.service, subject: request.subject, ttl_seconds: request.ttlSeconds };
      if (request.workbenchTaskId !== undefined) body['workbench_task_id'] = request.workbenchTaskId;
      return parseMinted(await send({ method: 'POST', path: MINTED_CREDENTIALS_PATH, token: minterToken, body }));
    },
    async revokeCredential(id, minterToken) {
      if (!MINTED_ID_PATTERN.test(id)) throw new Error('invalid minted credential id');
      await send({ method: 'DELETE', path: `${MINTED_CREDENTIALS_PATH}/${id}`, token: minterToken });
    },
    async mintRepoToken(project, minterToken) {
      return parseRepoToken(await send({ method: 'POST', path: RUN_REPO_TOKENS_PATH, token: minterToken, body: { project } }));
    },
    async serviceCatalog(minterToken) {
      return parseCatalog(await send({ method: 'GET', path: CONTEXT_PATH, token: minterToken }));
    },
    async listSelfDeploys(sinceIso, minterToken) {
      const sinceMs = Date.parse(sinceIso);
      if (Number.isNaN(sinceMs)) throw new Error('invalid self-deploy list since');
      const payload = await send({ method: 'GET', path: `${SELF_DEPLOYS_LIST_PATH}?limit=${SELF_DEPLOYS_LIST_LIMIT}`, token: minterToken });
      const rows = parseSelfDeployList(payload, sinceMs);
      if (rows === undefined) throw new KegError('keg self-deploy list has no items', STATUS_BAD_RESPONSE);
      return rows;
    },
    async releaseBranchPrefix(minterToken) {
      const payload = await send({ method: 'GET', path: `${SELF_DEPLOYS_LIST_PATH}?limit=1`, token: minterToken });
      const prefix = isRecord(payload) ? payload['release_branch_prefix'] : undefined;
      return typeof prefix === 'string' ? prefix : undefined;
    },
    async listQuietRestarts(minterToken) {
      return parseQuietRestarts(await send({ method: 'GET', path: `${SELF_DEPLOYS_LIST_PATH}?limit=${SELF_DEPLOYS_LIST_LIMIT}&quiet_restarts=shown`, token: minterToken }));
    },
  };
}
