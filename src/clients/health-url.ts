import type { KegServiceStatus } from './keg.js';

/**
 * Health for a service Bullpen has no per-service Keg token for (every minted-only service, INFRA-57
 * design A): an unauthenticated GET of the project's own health URL from config/projects.json.
 * 200 is healthy, any other status unhealthy; a network error throws, so callers count a failed
 * check, not an unhealthy service.
 */
const HEALTH_TIMEOUT_MS = 10_000;
const HTTP_OK = 200;
export const HEALTH_URL_SOURCE = 'health_url';

export async function healthUrlStatus(service: string, url: string, fetchFn: typeof fetch): Promise<KegServiceStatus> {
  const response = await fetchFn(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  const status = response.status;
  // Only the status matters: discard the body now rather than leave it unconsumed until GC.
  try {
    await response.body?.cancel();
  } catch {
    // A body that fails to cancel does not change the verdict.
  }
  return { service, healthy: status === HTTP_OK, detail: { source: HEALTH_URL_SOURCE, url, status } };
}
