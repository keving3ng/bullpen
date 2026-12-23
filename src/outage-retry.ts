import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchClient } from './clients/workbench.js';
import { ASK_FIRST_LABELS, hasWorkbenchHoldLabel } from './ask-first-labels.js';
import { refuseHeldTicket } from './holds.js';
import { reportSafely, sleepUnlessAborted } from './async.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/**
 * BULLPEN-193: a run that failed to start only because GitHub or the vault was down is not a question for Kevin
 * ("Retry?"): Bullpen moves the ticket back to Ready itself once that service answers again, at most twice per day.
 * A ticket that stays with Kevin (security, decision or human labels) is never moved; neither is one whose blocker
 * someone has changed since. After the second retry, a third such failure is left blocked for Leon to raise.
 * BULLPEN-258: retries back off. A retry waits OUTAGE_RETRY_BACKOFF_MS after the failure, doubled for each retry
 * already made in the window, so a service that answers and fails again is not hit on every sweep.
 */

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
const NETWORK_DOWN = /could not resolve host|failed to connect|connection (?:timed out|reset|refused)|operation timed out|returned error: 5\d\d|(?:http|status)(?: code)?:? ?50[0234]\b|service unavailable|bad gateway|gateway time-?out|early eof|remote end hung up unexpectedly|\beconnreset\b|\betimedout\b|\beconnrefused\b|\benotfound\b|\beai_again\b/i;

/**
 * The service whose outage alone explains a setup failure, or undefined. The vault by its own code (never a missing
 * secret or a refused login); GitHub only for a network or 5xx failure that names it (a rejected token is not an outage).
 */
export function outageOf(message: string): OutageService | undefined {
  if (VAULT_DOWN.test(message)) return 'vault';
  if (GITHUB_NAMED.test(message) && NETWORK_DOWN.test(message)) return 'GitHub';
  return undefined;
}

/** The blocker line for an outage failure: says that Bullpen retries it, so nobody asks Kevin. */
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
  /** When the run failed, by the caller's clock; undefined for a failure recorded before BULLPEN-258 (retried at once). */
  failedAt: Date | undefined;
  /** Retries already made in the window. */
  retries: number;
}

function retriesSince(db: DatabaseSync, ticket: string, since: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'outage_retry' AND ticket = ? AND ts >= ? AND json_extract(payload, '$.action') = 'retried'").get(ticket, since);
  return Number(row?.['n'] ?? 0);
}

/** Tickets whose latest outage failure (within the window) is not handled yet and still has a retry left. */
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

/** True once the backoff after this failure has passed: OUTAGE_RETRY_BACKOFF_MS, doubled per retry already made. */
function isRetryDue(pending: PendingRetry, now: Date): boolean {
  if (pending.failedAt === undefined) return true;
  const delayMs = OUTAGE_RETRY_BACKOFF_MS * 2 ** pending.retries;
  return now.getTime() - pending.failedAt.getTime() >= delayMs;
}

/** Why a question about this ticket is not for Kevin (Bullpen retries it itself), or undefined. */
export function outageRetryRefusal(db: DatabaseSync, ticket: string, now: Date): string | undefined {
  const pending = pendingRetries(db, now).find((each) => each.ticket === ticket.toUpperCase());
  if (pending === undefined) return undefined;
  return `not sent: ${pending.ticket} failed only because ${pending.service === 'vault' ? 'the vault' : 'GitHub'} was down; Bullpen moves it back to Ready itself once that answers again, so do not ask Kevin whether to retry`;
}

export interface OutageRetryDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  /** The health check: true when the service answers again. Must settle. */
  healthy: (service: OutageService) => Promise<boolean>;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  /** True when the ticket's project is protected (dispatch-authority.ts): Bullpen never moves its tickets. Wired in src/app.ts. */
  isProtectedTicket: (ticket: TicketState['ticket']) => boolean;
}

function settle(deps: OutageRetryDeps, pending: PendingRetry, action: 'retried' | 'skipped', extra: Record<string, unknown>): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'outage_retry', project: pending.project, ticket: pending.ticket, payload: { action, service: pending.service, runId: pending.runId, ...extra } });
}

/** Moves one ticket back to Ready, unless it stays with Kevin or moved on (each settled, so it is not tried again). */
async function retryOne(deps: OutageRetryDeps, each: PendingRetry): Promise<boolean> {
  const state = await deps.workbench.getTicketState(each.ticket);
  const kept = state.ticket.labels.map((label) => label.toLowerCase()).find((label) => ASK_FIRST_LABELS.includes(label));
  if (kept !== undefined) {
    settle(deps, each, 'skipped', { why: `label ${kept} stays with Kevin` });
    return false;
  }
  // BULLPEN-282: a held ticket (a Workbench hold label, or Kevin's or Leon's /hold) stays out: a retry never takes it back to Ready.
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
  await deps.workbench.updateTicket(each.ticket, state.ticket.version, { status: READY_STATUS, blocker: null });
  const since = new Date(deps.now().getTime() - OUTAGE_RETRY_WINDOW_MS).toISOString();
  settle(deps, each, 'retried', { attempt: retriesSince(deps.db, each.ticket, since) + 1 });
  return true;
}

/**
 * One pass: the tickets moved back to Ready. A service still down, or a failure still in its backoff, leaves its
 * tickets for a later pass; the question to Kevin stays refused meanwhile (outageRetryRefusal).
 */
export async function retryOutageFailures(deps: OutageRetryDeps): Promise<string[]> {
  const health = new Map<OutageService, Promise<boolean>>();
  const moved: string[] = [];
  const now = deps.now();
  for (const each of pendingRetries(deps.db, now).filter((pending) => isRetryDue(pending, now))) {
    if (!health.has(each.service)) health.set(each.service, Promise.resolve().then(() => deps.healthy(each.service)).catch(() => false));
    if (!(await health.get(each.service))) continue;
    // Workbench may be down too: logged, and the next pass tries again.
    const done = await retryOne(deps, each).catch((error: unknown) => {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', ticket: each.ticket, payload: { stage: 'outage_retry', message: error instanceof Error ? error.message : String(error) } });
      return false;
    });
    if (done) moved.push(each.ticket);
  }
  return moved;
}

/** Every `intervalMs` until `signal` aborts. Never throws: a failure is passed to `onError`. */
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
