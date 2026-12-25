const FEED_PATH = '/api/cms/output-world';
const PUSH_TIMEOUT_MS = 30_000;

export async function postWorldFeed(fetchFn: typeof fetch, baseUrl: string, secret: string, body: string): Promise<number> {
  const response = await fetchFn(`${baseUrl}${FEED_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  try {
    await response.body?.cancel();
  } catch {}
  return response.status;
}
