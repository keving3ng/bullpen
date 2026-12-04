import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { exchangeLoginToken, loginTokenUsable, SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, sessionValid } from './sessions.js';

const HTTP_OK = 200;
const HTTP_SEE_OTHER = 303;
const HTTP_UNAUTHORIZED = 401;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const LOGIN_TOKEN_PARAM = 't';
const LOGIN_TOKEN_SHAPE = /^[0-9a-f]{64}$/;
const NOSNIFF_HEADER = 'nosniff';
const HOME_PATH = '/';
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';
/** A login form body is `t=` plus 64 hex characters; anything much larger is not one. */
const MAX_LOGIN_BODY_BYTES = 1024;
const UNAUTHENTICATED_PAGE = "Send /web to Leon's bot to get a login link.\n";
const BAD_LOGIN_PAGE = "This login link is invalid, used or expired. Send /web to Leon's bot for a new one.\n";
const BAD_FORM_PAGE = 'Sign in with the button on the login page.\n';
const COOKIE_ATTRIBUTES = `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`;
const SIGN_IN_STYLE = 'body{font:18px system-ui,sans-serif;margin:3rem 1.5rem;text-align:center}'
  + 'button{font:inherit;padding:1rem 2.5rem;border-radius:.6rem;border:0;background:#2b5cd6;color:#fff}';
const SIGN_IN_STYLE_HASH = createHash('sha256').update(SIGN_IN_STYLE).digest('base64');
/** The sign-in page runs no script, loads nothing, and may only post its form back to this origin. */
const SIGN_IN_CSP = `default-src 'none'; style-src 'sha256-${SIGN_IN_STYLE_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

export interface WebAuthDeps {
  db: DatabaseSync;
  now(): Date;
}

function sendPlainPage(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': NOSNIFF_HEADER });
  res.end(body);
}

/** The sign-in page. `token` has already matched LOGIN_TOKEN_SHAPE (hex only), so it is safe inside the attribute. */
function signInPage(token: string): string {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">'
    + `<title>Bullpen sign in</title><style>${SIGN_IN_STYLE}</style></head><body>`
    + `<p>Bullpen</p><form method="post" action="/login"><input type="hidden" name="${LOGIN_TOKEN_PARAM}" value="${token}">`
    + '<button type="submit">Sign in</button></form></body></html>';
}

function isWellFormedToken(token: string | null): token is string {
  return token !== null && LOGIN_TOKEN_SHAPE.test(token);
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

/**
 * GET /login?t=<token>: shows a "Sign in" button that posts the token, and never burns it, so a link
 * prefetcher or preview crawler cannot use the link up. A token that could not sign in gets the 401 page.
 */
export function handleLoginPage(query: URLSearchParams, res: ServerResponse, deps: WebAuthDeps): void {
  const token = query.get(LOGIN_TOKEN_PARAM);
  if (!isWellFormedToken(token) || !loginTokenUsable(deps.db, token, deps.now())) {
    return sendPlainPage(res, HTTP_UNAUTHORIZED, BAD_LOGIN_PAGE);
  }
  res.writeHead(HTTP_OK, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': SIGN_IN_CSP,
    'x-content-type-options': NOSNIFF_HEADER,
  });
  res.end(signInPage(token));
}

/** Burns the token: a good one sets the session cookie and redirects home; anything else is the 401 page. */
function exchangeAndRedirect(token: string | null, res: ServerResponse, deps: WebAuthDeps): void {
  const sessionId = isWellFormedToken(token) ? exchangeLoginToken(deps.db, token, deps.now()) : undefined;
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

function isFormBody(req: IncomingMessage): boolean {
  const contentType = req.headers['content-type'] ?? '';
  return contentType.split(';')[0]?.trim().toLowerCase() === FORM_CONTENT_TYPE;
}

/** POST /login with a form body `t=<token>`: the only request that uses up a login token. */
export function handleLoginSubmit(req: IncomingMessage, res: ServerResponse, deps: WebAuthDeps): void {
  if (!isFormBody(req)) {
    req.resume();
    return sendPlainPage(res, HTTP_UNSUPPORTED_MEDIA_TYPE, BAD_FORM_PAGE);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const onData = (chunk: Buffer): void => {
    bytes += chunk.length;
    if (bytes <= MAX_LOGIN_BODY_BYTES) {
      chunks.push(chunk);
      return;
    }
    // Answer now and stop reading: a client streaming an endless body must not hold the connection open.
    req.off('data', onData);
    req.off('end', onEnd);
    req.pause();
    res.on('finish', () => req.destroy());
    res.setHeader('connection', 'close');
    sendPlainPage(res, HTTP_PAYLOAD_TOO_LARGE, BAD_FORM_PAGE);
  };
  const onEnd = (): void => {
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    exchangeAndRedirect(form.get(LOGIN_TOKEN_PARAM), res, deps);
  };
  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', (error: Error) => {
    console.error('[web] login form read failed:', error.message);
    res.destroy();
  });
}
