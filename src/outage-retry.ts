import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchClient } from './clients/workbench.js';
import { ASK_FIRST_LABELS, hasWorkbenchHoldLabel } from './ask-first-labels.js';
import { refuseHeldTicket } from './holds.js';
import { reportSafely, sleepUnlessAborted } from './async.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { endedWait, needsKevinFirst, offKevinListField } from './off-kevin-list.js';

export type OutageService = 'GitHub' | 'vault';

export const OUTAGE_RETRY_MAX = 2;
export const OUTAGE_RETRY_WINDOW_MS = 24 * 60 * 60_000;
export const OUTAGE_RETRY_SWEEP_MS = 5 * 60_000;
export const OUTAGE_RETRY_BACKOFF_MS = 15 * 60_000;
const ACTOR = 'bullpen';
const READY_STATUS = 'ready';
const BLOCKED_STATUS = 'blocked';

const VAULT_DOWN = /\bvault_unavailable\b/;
const GITHUB_NAMED = /github/i;
export const NETWORK_DOWN = /could not resolve host|failed to connect|connection (?:timed out|reset|refused)|operation timed out|returned error: 5\d\d|(?:http|status)(?: code)?:? ?50[0234]\b|service unavailable|bad gateway|gateway time-?out|early eof|remote end hung up unexpectedly|\beconnreset\b|\betimedout\b|\beconnrefused\b|\benotfound\b|\beai_again\b/i;

export function outageOf(message: string): OutageService | undefined {
  if (VAULT_DOWN.test(message)) return 'vault';
  if (GITHUB_NAMED.test(message) && NETWORK_DOWN.test(message)) return 'GitHub';
  return undefined;
}

export function outageReason(service: OutageService): string {
  return `${service === 'vault' ? 'the vault' : 'GitHub'} was down; Bullpen moves the ticket back to Ready once it answers again (at most ${OUTAGE_RETRY_MAX} times a day)`;
}

export function recordOutageFailure(db: DatabaseSync, redactor: Redactor, failure: { project: string; ticket: string; runId: string; service: OutageService; failedAt: Date }): void {
  appendEvent(db, redactor, { actor: ACTOR, kind: 'outage_retry', project: failure.project, ticket: failure.ticket, payload: { action: 'failed', service: failure.service, runId: failure.runId, failedAt: failure.failedAt.toISOString() } });
}

interface PendingRetry {
  ticket: string;
  project: string;
  service: OutageService;
  runId: string;
  failedAt: Date | undefined;
  retries: number;
}

function retriesSince(db: DatabaseSync, ticket: string, since: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'outage_retry' AND ticket = ? AND ts >= ? AND json_extract(payload, '$.action') = 'retried'").get(ticket, since);
  return Number(row?.['n'] ?? 0);
}

function pendingRetries(db: DatabaseSync, now: Date): PendingRetry[] {
  const since = new Date(now.getTime() - OUTAGE_RETRY_WINDOW_MS).toISOString();
  const rows = db
    .prepare("SELECT ticket, project, payload FROM events e WHERE kind = 'outage_retry' AND ts >= ? AND ticket IS NOT NULL AND id = (SELECT MAX(id) FROM events l WHERE l.kind = 'outage_retry' AND l.ticket = e.ticket) AND json_extract(payload, '$.action') = 'failed'")
    .all(since);
  return rows.flatMap((row) => {
    const ticket = String(row['ticket']);
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const retries = retriesSince(db, ticket, since);
    if (retries >= OUTAGE_RETRY_MAX) return [];
    const failedAt = typeof payload['failedAt'] === 'string' ? new Date(payload['failedAt']) : undefined;
    return [{ ticket, project: String(row['project'] ?? ''), service: payload['service'] === 'vault' ? 'vault' : 'GitHub', runId: String(payload['runId'] ?? ''), failedAt, retries }];
  });
}

function isRetryDue(pending: PendingRetry, now: Date): boolean {
  if (pending.failedAt === undefined) return true;
  const delayMs = OUTAGE_RETRY_BACKOFF_MS * 2 ** pending.retries;
  return now.getTime() - pending.failedAt.getTime() >= delayMs;
}

export function outageRetryRefusal(db: DatabaseSync, ticket: string, now: Date): string | undefined {
  const pending = pendingRetries(db, now).find((each) => each.ticket === ticket.toUpperCase());
  if (pending === undefined) return undefined;
  return `not sent: ${pending.ticket} failed only because ${pending.service === 'vault' ? 'the vault' : 'GitHub'} was down; Bullpen moves it back to Ready itself once that answers again, so do not ask Kevin whether to retry`;
}

export interface OutageRetryDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  healthy: (service: OutageService) => Promise<boolean>;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  isProtectedTicket: (ticket: TicketState['ticket']) => boolean;
}

function settle(deps: OutageRetryDeps, pending: PendingRetry, action: 'retried' | 'skipped', extra: Record<string, unknown>): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'outage_retry', project: pending.project, ticket: pending.ticket, payload: { action, service: pending.service, runId: pending.runId, ...extra } });
}

async function retryOne(deps: OutageRetryDeps, each: PendingRetry): Promise<boolean> {
  const state = await deps.workbench.getTicketState(each.ticket);
  const kept = state.ticket.labels.map((label) => label.toLowerCase()).find((label) => ASK_FIRST_LABELS.includes(label));
  if (kept !== undefined) {
    settle(deps, each, 'skipped', { why: `label ${kept} stays with Kevin` });
    return false;
  }
  if (hasWorkbenchHoldLabel(state.ticket.labels) || refuseHeldTicket(deps.db, each.ticket, deps.now()) !== undefined) {
    settle(deps, each, 'skipped', { why: 'the ticket is on hold' });
    return false;
  }
  if (deps.isProtectedTicket(state.ticket)) {
    settle(deps, each, 'skipped', { why: 'a protected project stays with Kevin' });
    return false;
  }
  if (state.ticket.status !== BLOCKED_STATUS || state.blocker?.reason.includes(outageReason(each.service)) !== true) {
    settle(deps, each, 'skipped', { why: 'the ticket moved on' });
    return false;
  }
  if (needsKevinFirst(state)) {
    settle(deps, each, 'skipped', { why: 'the ticket waits for a step or an answer from Kevin' });
    return false;
  }
  const ended = endedWait(deps.redactor, state, `The run failed only because ${each.service === 'vault' ? 'the vault' : 'GitHub'} was down, and it answers again.`);
  await deps.workbench.updateTicket(each.ticket, state.ticket.version, { status: READY_STATUS, blocker: null, ...offKevinListField(ended) });
  const since = new Date(deps.now().getTime() - OUTAGE_RETRY_WINDOW_MS).toISOString();
  settle(deps, each, 'retried', { attempt: retriesSince(deps.db, each.ticket, since) + 1 });
  return true;
}

export async function retryOutageFailures(deps: OutageRetryDeps): Promise<string[]> {
  const health = new Map<OutageService, Promise<boolean>>();
  const moved: string[] = [];
  const now = deps.now();
  for (const each of pendingRetries(deps.db, now).filter((pending) => isRetryDue(pending, now))) {
    if (!health.has(each.service)) health.set(each.service, Promise.resolve().then(() => deps.healthy(each.service)).catch(() => false));
    if (!(await health.get(each.service))) continue;
    const done = await retryOne(deps, each).catch((error: unknown) => {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', ticket: each.ticket, payload: { stage: 'outage_retry', message: error instanceof Error ? error.message : String(error) } });
      return false;
    });
    if (done) moved.push(each.ticket);
  }
  return moved;
}

export async function runOutageRetrySweep(deps: OutageRetryDeps, signal: AbortSignal, onError: (error: unknown) => void, intervalMs = OUTAGE_RETRY_SWEEP_MS): Promise<void> {
  while (!signal.aborted) {
    await sleepUnlessAborted(intervalMs, signal);
    if (signal.aborted) return;
    try {
      await retryOutageFailures(deps);
    } catch (error) {
      reportSafely(onError, error);
    }
  }
}
