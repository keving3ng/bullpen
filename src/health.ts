import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';

export const READY_MAX_POLL_AGE_MS = 120_000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

export interface HealthDeps {
  isDbOk(): boolean;
  /** Epoch ms of the last successful Telegram poll (Telegram.lastPollOkAt), or undefined before the first. */
  lastPollOkAt(): number | undefined;
  now(): number;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isReady(deps: HealthDeps): boolean {
  const polledAt = deps.lastPollOkAt();
  if (polledAt === undefined) return false;
  return deps.now() - polledAt < READY_MAX_POLL_AGE_MS;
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
