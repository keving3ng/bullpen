import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';

export const READY_MAX_POLL_AGE_MS = 120_000;
/** Three 60 s scheduler ticks: a missed tick or two is tolerated, a stalled loop is not. */
export const READY_MAX_TICK_AGE_MS = 180_000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

export interface HealthDeps {
  isDbOk(): boolean;
  /** Epoch ms of the last successful Telegram poll (Telegram.lastPollOkAt), or undefined before the first. */
  lastPollOkAt(): number | undefined;
  /** Epoch ms when the scheduler last started a tick (Scheduler.lastTickAt), or undefined before the first. */
  lastSchedulerTickAt(): number | undefined;
  now(): number;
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

/** Serves only GET /healthz and GET /readyz. The caller calls `listen`. */
export function createHealthServer(deps: HealthDeps): Server {
  return createServer((req, res) => {
    if (req.method !== 'GET') return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    if (req.url === '/healthz') {
      const ok = safeDbOk(deps);
      return sendJson(res, ok ? HTTP_OK : HTTP_UNAVAILABLE, { ok });
    }
    if (req.url === '/readyz') {
      const ready = isReady(deps);
      return sendJson(res, ready ? HTTP_OK : HTTP_UNAVAILABLE, { ready });
    }
    return sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
  });
}
