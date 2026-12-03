/**
 * The publish-path check behind `dist/blog/publish-check-cli.js` (an operator one-shot, never run by the
 * app). It proves Bullpen's secret and URL reach kgeng.dev's CMS without making anything public:
 * PUT a fixed post with `published: false`, then confirm the public read does not show it.
 * The check post stays in the CMS, unpublished; a rerun only updates it.
 */

export const CHECK_SLUG = 'bullpen-publish-check';
const CHECK_TITLE = 'Bullpen publish check';
const CHECK_MARKDOWN = 'Not public. Written by Bullpen to check its publish path.';
const CHECK_SOURCE = 'bullpen';
const CHECK_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NOT_FOUND = 404;

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
/** The check post is publicly visible: someone must unpublish it. */
export const EXIT_PUBLIC = 3;

export interface PublishCheckDeps {
  baseUrl: string;
  fetch: typeof fetch;
  secret: string;
  print: (line: string) => void;
}

async function putUnpublished(deps: PublishCheckDeps): Promise<number> {
  const response = await deps.fetch(`${deps.baseUrl}/api/cms/posts/${CHECK_SLUG}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${deps.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: CHECK_TITLE, markdown: CHECK_MARKDOWN, source: CHECK_SOURCE, published: false }),
    redirect: 'error',
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  return response.status;
}

async function publicStatus(deps: PublishCheckDeps): Promise<number> {
  const response = await deps.fetch(`${deps.baseUrl}/api/posts/${CHECK_SLUG}`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  return response.status;
}

/** Runs the check and returns the exit code. Prints status codes only, never the secret. */
export async function runPublishCheck(deps: PublishCheckDeps): Promise<number> {
  const putStatus = await putUnpublished(deps);
  deps.print(`PUT ${deps.baseUrl}/api/cms/posts/${CHECK_SLUG} (published:false): HTTP ${putStatus}`);
  if (putStatus !== HTTP_OK && putStatus !== HTTP_CREATED) {
    deps.print('verdict: FAIL (the CMS refused the write; 401 = wrong secret, 503 = publishing not configured on kgeng.dev)');
    return EXIT_FAIL;
  }
  const getStatus = await publicStatus(deps);
  deps.print(`GET ${deps.baseUrl}/api/posts/${CHECK_SLUG} (public): HTTP ${getStatus}`);
  if (getStatus === HTTP_OK) {
    deps.print('verdict: PUBLIC (the check post is visible; it must be unpublished)');
    return EXIT_PUBLIC;
  }
  if (getStatus !== HTTP_NOT_FOUND) {
    deps.print('verdict: FAIL (unexpected public read status)');
    return EXIT_FAIL;
  }
  deps.print('verdict: PASS (Bullpen can write to the CMS; the check post is not public)');
  return EXIT_PASS;
}
