const HTTP_UNAUTHORIZED = 401;
/** A session probe that takes longer than this counts as a network problem, not a lost session. */
export const SESSION_PROBE_TIMEOUT_MS = 5_000;

/** The session cookie is gone or expired: the server answered 401 (a plain-text page, not JSON). */
export class SessionEndedError extends Error {
  constructor() {
    super('session ended');
    this.name = 'SessionEndedError';
  }
}

/** GETs one read-API path as JSON. Throws SessionEndedError on 401 and an Error on any other failure. */
export async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal });
  if (response.status === HTTP_UNAUTHORIZED) throw new SessionEndedError();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const body: unknown = await response.json();
  return body;
}

/** False only when the server says the session is over; a network failure or a 5 s timeout counts as still signed in. */
export async function sessionStillValid(probePath: string): Promise<boolean> {
  try {
    await getJson(probePath, AbortSignal.timeout(SESSION_PROBE_TIMEOUT_MS));
    return true;
  } catch (error) {
    return !(error instanceof SessionEndedError);
  }
}
