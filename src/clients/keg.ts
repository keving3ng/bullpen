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

export class KegError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'KegError';
    this.status = status;
  }
}

const REQUEST_TIMEOUT_MS = 15_000;
const STATUS_UNREACHABLE = 0;
const STATUS_BAD_RESPONSE = 502;
const RUNNING_STATE = 'running';

type JsonRecord = Record<string, unknown>;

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

export function createKegClient(opts: KegClientOptions): KegClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  async function fetchService(service: string): Promise<Response> {
    const token = await opts.getToken(service);
    const path = `/api/services/${encodeURIComponent(service)}`;
    try {
      return await opts.fetch(`${baseUrl}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, 'X-Agent': opts.agent },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new KegError(`keg unreachable: GET ${path}: ${detail}`, STATUS_UNREACHABLE);
    }
  }

  return {
    async serviceStatus(service) {
      const response = await fetchService(service);
      const payload: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const message = isRecord(payload) && typeof payload['error'] === 'string' ? payload['error'] : `keg HTTP ${response.status}`;
        throw new KegError(message, response.status);
      }
      if (!isRecord(payload)) throw new KegError('keg returned a non-object service status', STATUS_BAD_RESPONSE);
      return { service, healthy: isHealthy(payload), detail: payload };
    },
  };
}
