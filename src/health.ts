import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { API_PREFIX } from './web/api.js';
import type { ApiRouter } from './web/api.js';
import { handleLoginPage, handleLoginSubmit, requireSession } from './web/auth.js';
import type { WebAuthDeps } from './web/auth.js';
import { isStaticPath, serveStatic } from './web/static.js';
import type { StaticSite } from './web/static.js';
import type { EventStream } from './web/stream.js';
import { handleUpgrade } from './web/upgrade.js';

export const READY_MAX_POLL_AGE_MS = 120_000;
/** Three 60 s scheduler ticks: a missed tick or two is tolerated, a stalled loop is not. */
export const READY_MAX_TICK_AGE_MS = 180_000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const HEALTH_PATH = '/healthz';
const READY_PATH = '/readyz';
const DEEP_PARAM = 'deep';
const DEEP_VALUE = '1';
const QUERY_SEPARATOR = '?';
const LOGIN_PATH = '/login';
const HOME_PATH = '/';
/** Served at `/` only when no built site is wired (tests that exercise auth alone). */
const HOME_PAGE = 'Bullpen web UI: signed in.\n';

export interface HealthDeps {
  isDbOk(): boolean;
  /** Epoch ms of the last successful Telegram poll (Telegram.lastPollOkAt), or undefined before the first. */
  lastPollOkAt(): number | undefined;
  /** Epoch ms when the scheduler last started a tick (Scheduler.lastTickAt), or undefined before the first. */
  lastSchedulerTickAt(): number | undefined;
  /** Epoch ms when this process started (reported by /readyz?deep=1). */
  startedAt: number;
  now(): number;
  /** Web session auth. Absent: the server serves only the health routes. */
  web?: WebDeps;
}

/** The session-gated web: auth, plus the read API and the event stream when they are wired. */
export interface WebDeps extends WebAuthDeps {
  /** The /api/* read routes. Absent: /api/* paths are 404 (after the session check). */
  api?: ApiRouter;
  /** The /api/stream WebSocket. Absent: upgrades are refused. */
  stream?: WebStreamDeps;
  /** The built web UI at `/` and `/assets/*`. Absent: `/` is a plain signed-in page and `/assets/*` is 404. */
  site?: StaticSite;
}

export interface WebStreamDeps {
  events: EventStream;
  /** The exact Origin an upgrade must carry (BULLPEN_PUBLIC_URL's origin). */
  allowedOrigin: string;
}

/** The /readyz?deep=1 body (keg-config SELF-DEPLOY.md): epoch ms, null before the first tick or poll. */
export interface DeepReadiness {
  ready: boolean;
  started_at: number;
  last_scheduler_tick_at: number | null;
  last_poll_ok_at: number | null;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isRecent(at: number | undefined, now: number, maxAgeMs: number): boolean {
  if (at === undefined) return false;
  return now - at < maxAgeMs;
}

/** Ready: Telegram polled within 120 s and the scheduler ticked within 180 s. */
function isReady(deps: HealthDeps): boolean {
  const now = deps.now();
  if (!isRecent(deps.lastPollOkAt(), now, READY_MAX_POLL_AGE_MS)) return false;
  return isRecent(deps.lastSchedulerTickAt(), now, READY_MAX_TICK_AGE_MS);
}

function safeDbOk(deps: HealthDeps): boolean {
  try {
    return deps.isDbOk();
  } catch {
    return false;
  }
}

/** Splits a raw request target into path and query without URL parsing, which can throw on hostile input. */
function splitTarget(target: string | undefined): { path: string; query: URLSearchParams } {
  const raw = target ?? '/';
  const index = raw.indexOf(QUERY_SEPARATOR);
  if (index === -1) return { path: raw, query: new URLSearchParams() };
  return { path: raw.slice(0, index), query: new URLSearchParams(raw.slice(index + 1)) };
}

/** Same verdict as /readyz, with the signals behind it, for Keg's post-deploy health watch. */
export function deepReadiness(deps: HealthDeps): DeepReadiness {
  return {
    ready: isReady(deps),
    started_at: deps.startedAt,
    last_scheduler_tick_at: deps.lastSchedulerTickAt() ?? null,
    last_poll_ok_at: deps.lastPollOkAt() ?? null,
  };
}

function sendReadiness(deps: HealthDeps, res: ServerResponse, deep: boolean): void {
  if (!deep) {
    const ready = isReady(deps);
    return sendJson(res, ready ? HTTP_OK : HTTP_UNAVAILABLE, { ready });
  }
  const body = deepReadiness(deps);
  return sendJson(res, body.ready ? HTTP_OK : HTTP_UNAVAILABLE, { ...body });
}

function serveHome(res: ServerResponse): void {
  res.writeHead(HTTP_OK, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(HOME_PAGE);
}

/**
 * The web routes. Deny by default: every path except /login (GET shows the sign-in page; POST is routed above)
 * needs a session before it is routed, so a route added later cannot forget the check. Unknown paths with a
 * session fall through to the 404.
 */
function routeWeb(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, web: WebDeps): boolean {
  if (path === LOGIN_PATH) {
    handleLoginPage(query, res, web);
    return true;
  }
  if (!requireSession(req, res, web)) return true;
  if (path.startsWith(API_PREFIX) && web.api !== undefined) {
    web.api.serve(res, path, query);
    return true;
  }
  if (web.site !== undefined && isStaticPath(path)) {
    serveStatic(res, web.site, path);
    return true;
  }
  if (path !== HOME_PATH) return false;
  serveHome(res);
  return true;
}

/**
 * Serves GET /healthz and GET /readyz (and /readyz?deep=1), open to all, plus the session-gated web routes
 * (and the /api/stream WebSocket upgrade) when `deps.web` is set. Routes on the path; the caller calls `listen`.
 */
export function createHealthServer(deps: HealthDeps): Server {
  const server = createServer((req, res) => {
    const url = splitTarget(req.url);
    // POST /login is the one non-GET route: it is the only request that uses up a login token.
    if (req.method === 'POST' && url.path === LOGIN_PATH && deps.web !== undefined) return handleLoginSubmit(req, res, deps.web);
    if (req.method !== 'GET') return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    if (url.path === HEALTH_PATH) {
      const ok = safeDbOk(deps);
      return sendJson(res, ok ? HTTP_OK : HTTP_UNAVAILABLE, { ok });
    }
    if (url.path === READY_PATH) return sendReadiness(deps, res, url.query.get(DEEP_PARAM) === DEEP_VALUE);
    if (deps.web !== undefined && routeWeb(req, res, url.path, url.query, deps.web)) return;
    return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
  });
  const web = deps.web;
  const stream = web?.stream;
  // Without an `upgrade` listener Node destroys every upgrade request's socket.
  if (web !== undefined && stream !== undefined) {
    const upgradeDeps = { auth: web, stream: stream.events, allowedOrigin: stream.allowedOrigin };
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => handleUpgrade(req, socket, head, upgradeDeps));
  }
  return server;
}
