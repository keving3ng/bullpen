import { parseSelfDeployList, SELF_DEPLOYS_LIST_LIMIT, SELF_DEPLOYS_LIST_PATH } from './keg-self-deploys.js';
import type { KegSelfDeployRow } from './keg-self-deploys.js';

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
  /** Recorded by Keg as `<minter>:<subject>`; 1-80 of A-Z a-z 0-9 @ _ . : - */
  subject: string;
  ttlSeconds: number;
  /**
   * The run's Workbench ticket. Keg requires it when minting for a service with `self_deploy`
   * (bullpen itself) and records the ticket's provenance on the credential. Sent only when set.
   */
  workbenchTaskId?: string;
}

/** A short-lived service credential Keg minted; `token` is a secret, `id` (64 hex) only names it. */
export interface MintedKegCredential {
  token: string;
  id: string;
  /** Unix seconds. */
  expires: number;
}

/** Each registered service's catalog config, keyed by service name (Keg's `/api/context` `services`). */
export type KegServiceCatalog = Record<string, Record<string, unknown>>;

/**
 * Calls a minter credential may make. Every method takes the minter token as an argument: the
 * client never holds it, so only the code that read it (and registered it with the redactor) has it.
 */
export interface KegMinterClient {
  mintCredential(request: KegMintRequest, minterToken: string): Promise<MintedKegCredential>;
  /** A 404 (already revoked, expired or never ours) rejects too: see isAlreadyRevoked. */
  revokeCredential(id: string, minterToken: string): Promise<void>;
  /** Shared discovery: the services map of `/api/context`, which minters may read. */
  serviceCatalog(minterToken: string): Promise<KegServiceCatalog>;
  /** Bullpen's self-deploys created at or after `sinceIso`, newest first (the morning brief's list). */
  listSelfDeploys(sinceIso: string, minterToken: string): Promise<KegSelfDeployRow[]>;
}

export class KegError extends Error {
  readonly status: number;
  /** Keg's machine-readable `code`, when the error response carried one. */
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'KegError';
    this.status = status;
    this.code = code;
  }
}

/** Bullpen's minter name in Keg: a service opts in by listing it in its catalog `deployers`. */
export const KEG_MINTER_NAME = 'bullpen';
/** Keg never mints for these, whatever their deployers say (mirrors Keg's PROTECTED_MINT_SERVICES). */
const PROTECTED_MINT_SERVICES: readonly string[] = ['keg-config', 'workbench'];

const REQUEST_TIMEOUT_MS = 15_000;
const STATUS_UNREACHABLE = 0;
const STATUS_BAD_RESPONSE = 502;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const RUNNING_STATE = 'running';
/** Keg's only self-deploy mode: a service may list itself in `deployers` only with this mode. */
const SELF_DEPLOY_GATED_MODE = 'gated';
const MINTED_ID_PATTERN = /^[a-f0-9]{64}$/;
const MINTED_CREDENTIALS_PATH = '/api/minted-credentials';
const CONTEXT_PATH = '/api/context';
/** 403 codes meaning this service is not mintable by this minter (not opted in, or protected). */
const NOT_PERMITTED_CODES: readonly string[] = ['minter_not_permitted', 'protected_service'];
/** 404 code for a service Keg does not know. */
const UNREGISTERED_CODE = 'registration_required';

type JsonRecord = Record<string, unknown>;

/**
 * Why a mint failed: `not_permitted` (the service has not opted Bullpen in, is protected, or is not
 * registered), `unsupported` (a Keg without the minted-credentials endpoint: 404 with no code), or
 * `unavailable` (anything else: auth, limits, outage, network, a non-Keg error).
 */
export type MintFailureKind = 'not_permitted' | 'unsupported' | 'unavailable';

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Conservative: healthy only when Keg observed the container and it is running.
// The service-inspect response has no explicit health flag.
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

/** Keg's refusals of a self-deploy mint over the ticket's provenance (keg-self-deploy-contract.md §1). */
export type MintProvenanceCode = 'provenance_required' | 'provenance_unavailable' | 'provenance_mismatch';

const PROVENANCE_CODES: readonly MintProvenanceCode[] = ['provenance_required', 'provenance_unavailable', 'provenance_mismatch'];
/** Status each provenance code arrives with: 400 required, 409 unavailable, 403 mismatch. */
const PROVENANCE_STATUS: Record<MintProvenanceCode, number> = {
  provenance_required: 400,
  provenance_unavailable: 409,
  provenance_mismatch: 403,
};

/** The provenance code of a mint refusal, or undefined when it is any other failure. */
export function mintProvenanceCode(error: unknown): MintProvenanceCode | undefined {
  if (!(error instanceof KegError) || error.code === undefined) return undefined;
  const code = PROVENANCE_CODES.find((candidate) => candidate === error.code);
  if (code === undefined || error.status !== PROVENANCE_STATUS[code]) return undefined;
  return code;
}

/** A revoke 404: the credential is already gone (revoked, expired and swept, or never ours). */
export function isAlreadyRevoked(error: unknown): boolean {
  return error instanceof KegError && error.status === HTTP_NOT_FOUND;
}

/** Keg's self-minter exception: a service's catalog entry has `self_deploy.mode == "gated"`. */
function hasGatedSelfDeploy(config: JsonRecord): boolean {
  const selfDeploy = config['self_deploy'];
  return isRecord(selfDeploy) && selfDeploy['mode'] === SELF_DEPLOY_GATED_MODE;
}

/**
 * Whether Keg would mint for `service` to `minter`, from the catalog alone: the same rules as Keg's
 * require_mint_permitted, so presence and dispatch agree. A minter may mint for itself only when the
 * service's catalog has gated self-deploy (bullpen deploying bullpen through Keg's commit endpoint).
 */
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

/**
 * One authenticated JSON request; resolves to the parsed body of a 2xx, else rejects with a KegError.
 * The token travels only in the Authorization header: no error message ever carries it.
 */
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
      // The id becomes a path segment: only Keg's own id shape is ever sent.
      if (!MINTED_ID_PATTERN.test(id)) throw new Error('invalid minted credential id');
      await send({ method: 'DELETE', path: `${MINTED_CREDENTIALS_PATH}/${id}`, token: minterToken });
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
  };
}
