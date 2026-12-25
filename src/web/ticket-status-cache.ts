import type { TicketState } from '../clients/workbench.js';
import { reportSafely } from '../async.js';

const STATUS_TTL_MS = 60_000;

interface CachedStatus {
  status: string;
  atMs: number;
}

export interface TicketStatusCache {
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
