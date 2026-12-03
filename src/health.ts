import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';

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
/** Only used to parse the request path; the host is never read. */
const PARSE_BASE = 'http://localhost';

export interface HealthDeps {
  isDbOk(): boolean;
  /** Epoch ms of the last successful Telegram poll (Telegram.lastPollOkAt), or undefined before the first. */
  lastPollOkAt(): number | undefined;
  /** Epoch ms when the scheduler last started a tick (Scheduler.lastTickAt), or undefined before the first. */
  lastSchedulerTickAt(): number | undefined;
  /** Epoch ms when this process started (reported by /readyz?deep=1). */
  startedAt: number;
  now(): number;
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

/** Serves only GET /healthz and GET /readyz (and /readyz?deep=1). Routes on the path; the caller calls `listen`. */
export function createHealthServer(deps: HealthDeps): Server {
  return createServer((req, res) => {
    if (req.method !== 'GET') return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    const url = new URL(req.url ?? '/', PARSE_BASE);
    if (url.pathname === HEALTH_PATH) {
      const ok = safeDbOk(deps);
      return sendJson(res, ok ? HTTP_OK : HTTP_UNAVAILABLE, { ok });
    }
    if (url.pathname === READY_PATH) return sendReadiness(deps, res, url.searchParams.get(DEEP_PARAM) === DEEP_VALUE);
    return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
  });
}
