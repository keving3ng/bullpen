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
const HOME_PAGE = 'Bullpen web UI.\n';
const WRONG_HOST_PAGE = 'Wrong host.\n';
const NOT_ALLOWED_PAGE = 'Open Bullpen from the home network or Tailscale.\n';

export interface HealthDeps {
  isDbOk(): boolean;
  lastPollOkAt(): number | undefined;
  lastSchedulerTickAt(): number | undefined;
  jobReports?(): JobReport[];
  githubCredential?(): CredentialState;
  startedAt: number;
  now(): number;
  web?: WebDeps;
  allowConnection?: ConnectionGuard;
  botkit?: BotkitRouteDeps;
}

export interface WebDeps {
  auth: WebAuthDeps;
  publicOrigin: string;
  allowClient: ClientGate;
  proxyWatch?: ProxyWatch;
  api?: ApiRouter;
  stream?: EventStream;
  site?: StaticSite;
}

export interface JobReport {
  name: string;
  last_fire_at: number | null;
  last_status: string | null;
}

export interface DeepReadiness {
  ready: boolean;
  started_at: number;
  last_scheduler_tick_at: number | null;
  last_poll_ok_at: number | null;
  jobs?: JobReport[];
  github_credential?: CredentialState;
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

function safeJobReports(deps: HealthDeps): JobReport[] | undefined {
  if (deps.jobReports === undefined) return undefined;
  try {
    return deps.jobReports();
  } catch {
    return undefined;
  }
}

function splitTarget(target: string | undefined): { path: string; query: URLSearchParams } {
  const raw = target ?? '/';
  const index = raw.indexOf(QUERY_SEPARATOR);
  if (index === -1) return { path: raw, query: new URLSearchParams() };
  return { path: raw.slice(0, index), query: new URLSearchParams(raw.slice(index + 1)) };
}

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

function routeLoginSubmit(req: IncomingMessage, res: ServerResponse, web: WebDeps): void {
  res.setHeader('connection', 'close');
  if (!admitWeb(req, res, web)) {
    req.resume();
    return;
  }
  handleLoginSubmit(req, res, web.auth);
}

export function createHealthServer(deps: HealthDeps): Server {
  const botkitOnly = new WeakSet<Duplex>();
  const server = createServer((req, res) => {
    if (botkitOnly.has(req.socket) && !BOTKIT_ROUTES.includes(req.url ?? '')) {
      req.socket.destroy();
      return;
    }
    const url = splitTarget(req.url);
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
