import type { TicketState } from '../clients/workbench.js';
import { reportSafely } from '../async.js';

/**
 * BULLPEN-141: the front page reads synchronously, so it asks this cache for a ticket's Workbench status. A status
 * not held yet (or older than the TTL) reads as unknown while one read goes out in the background; the page polls,
 * so the next load has it. An unreadable ticket stays unknown, which the page treats as "still stuck".
 */

const STATUS_TTL_MS = 60_000;

interface CachedStatus {
  status: string;
  atMs: number;
}

export interface TicketStatusCache {
  /** The last known Workbench status of the ticket, or undefined when none is held yet. */
  statusOf(ticket: string): string | undefined;
}

export function createTicketStatusCache(
  read: (ticket: string) => Promise<TicketState>,
  now: () => Date,
  onError: (error: unknown) => void,
): TicketStatusCache {
  const held = new Map<string, CachedStatus>();
  const reading = new Set<string>();

  async function refresh(ticket: string): Promise<void> {
    reading.add(ticket);
    try {
      const state = await read(ticket);
      held.set(ticket, { status: state.ticket.status, atMs: now().getTime() });
    } catch (error) {
      reportSafely(onError, error);
    } finally {
      reading.delete(ticket);
    }
  }

  return {
    statusOf(ticket: string): string | undefined {
      const entry = held.get(ticket);
      const fresh = entry !== undefined && now().getTime() - entry.atMs < STATUS_TTL_MS;
      if (!fresh && !reading.has(ticket)) void refresh(ticket);
      return entry?.status;
    },
  };
}
