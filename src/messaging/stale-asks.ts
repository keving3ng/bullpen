import type { DatabaseSync } from 'node:sqlite';
import type { TicketState } from '../clients/workbench.js';
import { reportSafely } from '../async.js';
import { askNoticeRef, isAnswered, isSuperseded, sameBlocker, storedTicketAsk } from '../leon/ticket-decisions.js';
import type { TicketAsk } from '../leon/ticket-decisions.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { EDIT_WINDOW_MS } from './notifier.js';
import { waitingAskRefs } from './decision-queue.js';
import { refreshStaleNotices } from './stale-notices.js';
import type { EditResult, Notifier } from './notifier.js';

export const STALE_ASK_SWEEP_MS = 5 * 60 * 1000;
const SWEEP_ACTOR = 'bullpen';

export interface StaleAskDeps {
  db: DatabaseSync;
  redactor: Redactor;
  notifier: Pick<Notifier, 'editByRef'>;
  ticketState: (id: string) => Promise<TicketState>;
  now: () => Date;
  askMatches: (ticket: TicketState['ticket'], fingerprint: string) => boolean;
}

export function staleAskLabel(db: DatabaseSync, redactor: Redactor, ask: TicketAsk, state: TicketState): string | undefined {
  if (isSuperseded(db, ask)) return 'Withdrawn: replaced by a newer question';
  const status = /^[a-z_]{1,32}$/.test(state.ticket.status) ? state.ticket.status.replace(/_/g, ' ') : 'changed';
  if (state.ticket.status !== 'blocked') return `Withdrawn: ticket ${status}`;
  if (ask.blockerReason !== undefined && !sameBlocker(state, ask.blockerReason, redactor)) return 'Withdrawn: blocked on something else';
  return undefined;
}

function trackedAskIds(db: DatabaseSync, now: Date): number[] {
  const since = new Date(now.getTime() - EDIT_WINDOW_MS).toISOString();
  const rows = db
    .prepare("SELECT DISTINCT ref FROM notices WHERE kind = 'question' AND ref LIKE 'ask:%' AND sent = 1 AND message_id IS NOT NULL AND settled IS NULL AND ts >= ?")
    .all(since);
  const refs = new Set([...rows.map((row) => String(row['ref'])), ...waitingAskRefs(db)]);
  return [...refs].flatMap((ref) => {
    const match = /^ask:(\d+)$/.exec(ref);
    return match === null ? [] : [Number(match[1])];
  });
}

export async function refreshStaleAsks(deps: StaleAskDeps): Promise<Map<number, EditResult[]>> {
  const done = new Map<number, EditResult[]>();
  for (const eventId of trackedAskIds(deps.db, deps.now())) {
    const ask = storedTicketAsk(deps.db, eventId);
    if (ask === undefined || isAnswered(deps.db, eventId)) continue;
    let state: TicketState;
    try {
      state = await deps.ticketState(ask.ticket);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: SWEEP_ACTOR, kind: 'error', ticket: ask.ticket, payload: { stage: 'stale_ask', message } });
      continue;
    }
    const label = staleAskLabel(deps.db, deps.redactor, ask, state);
    if (label === undefined) continue;
    done.set(eventId, await deps.notifier.editByRef(askNoticeRef(eventId), (sent) => `${sent}\n${label}`));
  }
  return done;
}

export async function runStaleAskSweep(deps: StaleAskDeps, signal: AbortSignal, onError: (error: unknown) => void, intervalMs = STALE_ASK_SWEEP_MS): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, intervalMs);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
    if (signal.aborted) return;
    try {
      await refreshStaleAsks(deps);
      await refreshStaleNotices(deps);
    } catch (error) {
      reportSafely(onError, error);
    }
  }
}
