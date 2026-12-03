import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { exchangeLoginToken, SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, sessionValid } from './sessions.js';

const HTTP_SEE_OTHER = 303;
const HTTP_UNAUTHORIZED = 401;
const LOGIN_TOKEN_PARAM = 't';
const LOGIN_TOKEN_SHAPE = /^[0-9a-f]{64}$/;
const NOSNIFF_HEADER = 'nosniff';
const HOME_PATH = '/';
const UNAUTHENTICATED_PAGE = "Send /web to Leon's bot to get a login link.\n";
const BAD_LOGIN_PAGE = "This login link is invalid, used or expired. Send /web to Leon's bot for a new one.\n";
const COOKIE_ATTRIBUTES = `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`;

export interface WebAuthDeps {
  db: DatabaseSync;
  now(): Date;
}

function sendPlainPage(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': NOSNIFF_HEADER });
  res.end(body);
}

/** True when the request carries a valid session cookie. Writes nothing (the WebSocket upgrade has no response object). */
export function hasSession(req: IncomingMessage, deps: WebAuthDeps): boolean {
  return sessionValid(deps.db, req.headers.cookie, deps.now());
}

/** True when the request carries a valid session. Otherwise writes the 401 page and returns false. */
export function requireSession(req: IncomingMessage, res: ServerResponse, deps: WebAuthDeps): boolean {
  if (hasSession(req, deps)) return true;
  sendPlainPage(res, HTTP_UNAUTHORIZED, UNAUTHENTICATED_PAGE);
  return false;
}

/** GET /login?t=<token>: a good token sets the session cookie and redirects home; anything else is a 401 page. */
export function handleLogin(query: URLSearchParams, res: ServerResponse, deps: WebAuthDeps): void {
  const token = query.get(LOGIN_TOKEN_PARAM);
  const sessionId = token !== null && LOGIN_TOKEN_SHAPE.test(token) ? exchangeLoginToken(deps.db, token, deps.now()) : undefined;
  if (sessionId === undefined) return sendPlainPage(res, HTTP_UNAUTHORIZED, BAD_LOGIN_PAGE);
  res.writeHead(HTTP_SEE_OTHER, {
    location: HOME_PATH,
    'set-cookie': `${SESSION_COOKIE_NAME}=${sessionId}; ${COOKIE_ATTRIBUTES}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': NOSNIFF_HEADER,
  });
  res.end();
}
