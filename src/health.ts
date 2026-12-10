import { BOTKIT_PREFIX, BOTKIT_ROUTES, handleBotkitRequest } from './web/botkit-routes.js';
import type { BotkitRouteDeps } from './web/botkit-routes.js';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CredentialState } from './coordinator/credential-probe.js';
import { API_PREFIX } from './web/api.js';
import type { ApiRouter } from './web/api.js';
import { handleLoginPage, handleLoginSubmit, hasSession } from './web/auth.js';
import type { WebAuthDeps } from './web/auth.js';
import type { ClientGate } from './web/client-gate.js';
import type { ConnectionGuard } from './web/connection-guard.js';
import type { ProxyWatch } from './web/proxy-watch.js';
import { isPublicHost } from './web/host-check.js';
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
const HTTP_FORBIDDEN = 403;
const HOME_PATH = '/';
const LOGIN_PATH = '/login';
/** Served at `/` only when no built site is wired (tests that exercise routing alone). */
const HOME_PAGE = 'Bullpen web UI.\n';
const WRONG_HOST_PAGE = 'Wrong host.\n';
const NOT_ALLOWED_PAGE = 'Open Bullpen from the home network or Tailscale.\n';

export interface HealthDeps {
  isDbOk(): boolean;
  /** Epoch ms of the last successful Telegram poll (Telegram.lastPollOkAt), or undefined before the first. */
  lastPollOkAt(): number | undefined;
  /** Epoch ms when the scheduler last started a tick (Scheduler.lastTickAt), or undefined before the first. */
  lastSchedulerTickAt(): number | undefined;
  /** The scheduled jobs reported by /readyz?deep=1, for Keg's late-job alarm (INFRA-103). */
  jobReports?(): JobReport[];
  /** BULLPEN-153: the GitHub credential's state, reported beside readiness and never part of it. Absent: not reported. */
  githubCredential?(): CredentialState;
  /** Epoch ms when this process started (reported by /readyz?deep=1). */
  startedAt: number;
  now(): number;
  /** The read-only web. Absent: the server serves only the health routes. */
  web?: WebDeps;
  /**
   * BULLPEN-89: what a TCP peer may reach (connection-guard.ts). A connection from inside Bullpen's own container is
   * dropped as it is accepted; one from another container may carry only botkit's routes, checked on every request.
   * Absent: every connection may reach everything.
   */
  allowConnection?: ConnectionGuard;
  /** botkit's internal endpoints, with their own bearer secret. Absent: they are 404. */
  botkit?: BotkitRouteDeps;
}

/**
 * The open, read-only web (BULLPEN-89: no login on the home network). Every web request must carry
 * BULLPEN_PUBLIC_URL's host and pass the client gate. Kevin's chat with Leon needs a session from his /web link
 * (directive #23); nothing else does. Anything that changes state or speaks to Leon as Kevin must not be added
 * here without its own login.
 */
export interface WebDeps {
  /** The chat login: one-time /web links exchanged at /login for a 12-hour session (sessions.ts). */
  auth: WebAuthDeps;
  /** BULLPEN_PUBLIC_URL's origin: the only Host the web answers and the only Origin a stream may carry. */
  publicOrigin: string;
  /** BULLPEN-89: refuses containers and anything outside the home network and Tailscale (client-gate.ts). */
  allowClient: ClientGate;
  /** BULLPEN-113: notes a refused request from an untrusted Docker gateway; the verdict is unchanged. */
  proxyWatch?: ProxyWatch;
  /** The /api/* read routes. Absent: /api/* paths are 404. */
  api?: ApiRouter;
  /** The /api/stream WebSocket. Absent: upgrades are refused. */
  stream?: EventStream;
  /** The built web UI at `/` and `/assets/*`. Absent: `/` is a plain page and `/assets/*` is 404. */
  site?: StaticSite;
}

/** One active built-in job and how its latest fire time went. */
export interface JobReport {
  name: string;
  last_fire_at: number | null;
  last_status: string | null;
}

/** The /readyz?deep=1 body (keg-config SELF-DEPLOY.md): epoch ms, null before the first tick or poll. */
export interface DeepReadiness {
  ready: boolean;
  started_at: number;
  last_scheduler_tick_at: number | null;
  last_poll_ok_at: number | null;
  jobs?: JobReport[];
  github_credential?: CredentialState;
  /** BULLPEN-113: present only while a proxy warning is active today. */
  warnings?: string[];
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

/** The job reports, or undefined when they cannot be read: a failed query must never crash a health probe. */
function safeJobReports(deps: HealthDeps): JobReport[] | undefined {
  if (deps.jobReports === undefined) return undefined;
  try {
    return deps.jobReports();
  } catch {
    return undefined;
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
  const jobs = safeJobReports(deps);
  const warnings = deps.web?.proxyWatch?.warnings() ?? [];
  return {
    ready: isReady(deps),
    started_at: deps.startedAt,
    last_scheduler_tick_at: deps.lastSchedulerTickAt() ?? null,
    last_poll_ok_at: deps.lastPollOkAt() ?? null,
    ...(jobs === undefined ? {} : { jobs }),
    ...credentialField(deps),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

/** The credential state for the body, or nothing: a failing read must never crash a health probe or fail readiness. */
function credentialField(deps: HealthDeps): { github_credential?: CredentialState } {
  if (deps.githubCredential === undefined) return {};
  try {
    return { github_credential: deps.githubCredential() };
  } catch {
    return { github_credential: 'unknown' };
  }
}

function sendReadiness(deps: HealthDeps, res: ServerResponse, deep: boolean): void {
  if (!deep) {
    const ready = isReady(deps);
    return sendJson(res, ready ? HTTP_OK : HTTP_UNAVAILABLE, { ready, ...credentialField(deps) });
  }
  const body = deepReadiness(deps);
  return sendJson(res, body.ready ? HTTP_OK : HTTP_UNAVAILABLE, { ...body });
}

function sendPlain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

/** True when the Host is BULLPEN_PUBLIC_URL's and the client passes the gate; otherwise writes the 403 and returns false. */
function admitWeb(req: IncomingMessage, res: ServerResponse, web: WebDeps): boolean {
  if (!isPublicHost(req, web.publicOrigin)) {
    sendPlain(res, HTTP_FORBIDDEN, WRONG_HOST_PAGE);
    return false;
  }
  if (!web.allowClient(req)) {
    web.proxyWatch?.observe(req);
    sendPlain(res, HTTP_FORBIDDEN, NOT_ALLOWED_PAGE);
    return false;
  }
  return true;
}

/**
 * The web routes. Deny by default: every path is refused (403) before it is routed unless the Host is
 * BULLPEN_PUBLIC_URL's and the client passes the gate, so a route added later cannot forget the checks.
 * The read API leaves the chat out without a session. Unknown paths fall through to the 404.
 */
function routeWeb(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, web: WebDeps): boolean {
  if (!admitWeb(req, res, web)) return true;
  if (path === LOGIN_PATH) {
    handleLoginPage(query, res, web.auth);
    return true;
  }
  if (path.startsWith(API_PREFIX) && web.api !== undefined) {
    web.api.serve(res, path, query, hasSession(req, web.auth));
    return true;
  }
  if (web.site !== undefined && isStaticPath(path)) {
    serveStatic(res, web.site, path);
    return true;
  }
  if (path !== HOME_PATH) return false;
  sendPlain(res, HTTP_OK, HOME_PAGE);
  return true;
}

/** POST /login, the one non-GET web route: it uses up a login token for a chat session. Same Host and client checks first. */
function routeLoginSubmit(req: IncomingMessage, res: ServerResponse, web: WebDeps): void {
  res.setHeader('connection', 'close');
  if (!admitWeb(req, res, web)) {
    req.resume();
    return;
  }
  handleLoginSubmit(req, res, web.auth);
}

/**
 * Serves GET /healthz and GET /readyz (and /readyz?deep=1), open to any Host for Keg, plus the host-checked,
 * read-only web routes (and the /api/stream WebSocket upgrade) when `deps.web` is set. Only GET is served,
 * apart from POST /login (a chat session) and botkit's own routes: nothing on the open page changes anything.
 * Routes on the path; the caller calls `listen`.
 */
export function createHealthServer(deps: HealthDeps): Server {
  /** Sockets of other containers, which may carry only botkit's routes. */
  const botkitOnly = new WeakSet<Duplex>();
  const server = createServer((req, res) => {
    // Per request, so keep-alive and pipelined requests are checked too. Only the exact request target passes:
    // an encoded or dot segment, a query or an absolute URL does not match.
    if (botkitOnly.has(req.socket) && !BOTKIT_ROUTES.includes(req.url ?? '')) {
      req.socket.destroy();
      return;
    }
    const url = splitTarget(req.url);
    // botkit is a container, so this comes before the web's client gate; it has its own bearer secret.
    if (deps.botkit !== undefined && url.path.startsWith(BOTKIT_PREFIX)) return handleBotkitRequest(req, res, url.path, deps.botkit);
    if (req.method === 'POST' && url.path === LOGIN_PATH && deps.web !== undefined) return routeLoginSubmit(req, res, deps.web);
    if (req.method !== 'GET') return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    if (url.path === HEALTH_PATH) {
      const ok = safeDbOk(deps);
      return sendJson(res, ok ? HTTP_OK : HTTP_UNAVAILABLE, { ok });
    }
    if (url.path === READY_PATH) return sendReadiness(deps, res, url.query.get(DEEP_PARAM) === DEEP_VALUE);
    if (deps.web !== undefined && routeWeb(req, res, url.path, url.query, deps.web)) return;
    return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
  });
  const allowConnection = deps.allowConnection;
  if (allowConnection !== undefined) {
    server.on('connection', (socket) => {
      const access = allowConnection(socket.remoteAddress);
      if (access === 'none') socket.destroy();
      if (access === 'botkit') botkitOnly.add(socket);
    });
  }
  const web = deps.web;
  const stream = web?.stream;
  // Without an `upgrade` listener Node destroys every upgrade request's socket.
  if (web !== undefined && stream !== undefined) {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (botkitOnly.has(socket)) {
        socket.destroy();
        return;
      }
      handleUpgrade(req, socket, head, { stream, publicOrigin: web.publicOrigin, allowClient: web.allowClient, auth: web.auth });
    });
  }
  return server;
}
