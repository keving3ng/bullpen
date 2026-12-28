const FEED_PATH = '/api/cms/output-world';
const DETAILS_PATH = '/api/cms/output-world/details';
const PUSH_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const MISSING_STATUSES: ReadonlySet<number> = new Set([404, 405]);

async function post(fetchFn: typeof fetch, url: string, secret: string, body: string): Promise<Response> {
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  try {
    await response.body?.cancel();
  } catch {}
  return response;
}

export async function postWorldFeed(fetchFn: typeof fetch, baseUrl: string, secret: string, body: string): Promise<number> {
  return (await post(fetchFn, `${baseUrl}${FEED_PATH}`, secret, body)).status;
}

export type DetailsReply = { outcome: 'accepted' } | { outcome: 'no_route' } | { outcome: 'refused'; status: number };

export async function postWorldDetails(fetchFn: typeof fetch, baseUrl: string, secret: string, body: string): Promise<DetailsReply> {
  const response = await post(fetchFn, `${baseUrl}${DETAILS_PATH}`, secret, body);
  const isJson = response.headers.get('content-type')?.startsWith('application/json') === true;
  if (response.status === HTTP_OK) return isJson ? { outcome: 'accepted' } : { outcome: 'no_route' };
  if (MISSING_STATUSES.has(response.status)) return { outcome: 'no_route' };
  return { outcome: 'refused', status: response.status };
}
