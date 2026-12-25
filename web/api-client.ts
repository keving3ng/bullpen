const HTTP_UNAUTHORIZED = 401;
const REQUEST_TIMEOUT_MS = 10_000;

export class HttpError extends Error {
  constructor(path: string, readonly status: number) {
    super(`${path}: HTTP ${status}`);
  }
}

export async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new HttpError(path, response.status);
  const body: unknown = await response.json();
  return body;
}

export function isLoginRequired(error: unknown): boolean {
  return error instanceof HttpError && error.status === HTTP_UNAUTHORIZED;
}
