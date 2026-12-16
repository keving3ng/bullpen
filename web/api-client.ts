const HTTP_UNAUTHORIZED = 401;
/** A request unanswered this long fails like any other error, so one that hangs cannot keep the page hidden (BULLPEN-158). */
const REQUEST_TIMEOUT_MS = 10_000;

/** A read-API answer that was not 2xx. */
export class HttpError extends Error {
  constructor(path: string, readonly status: number) {
    super(`${path}: HTTP ${status}`);
  }
}

/**
 * GETs one read-API path as JSON. Throws an Error on any failure. Same-origin credentials: the chat session
 * cookie (SameSite=Strict, from Kevin's /web link) is the only cookie the page has, and only /api/chat needs it.
 */
export async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new HttpError(path, response.status);
  const body: unknown = await response.json();
  return body;
}

/** True for the 401 the API gives a chat read without a session (BULLPEN-89, directive #23). */
export function isLoginRequired(error: unknown): boolean {
  return error instanceof HttpError && error.status === HTTP_UNAUTHORIZED;
}
