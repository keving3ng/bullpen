import type { TicketState } from '../clients/workbench.js';
import { reportSafely } from '../async.js';

const STATUS_TTL_MS = 60_000;
const BLOCKED = 'blocked';

interface CachedValue<T> {
  value: T;
  atMs: number;
}

export interface TicketStatusCache {
  statusOf(ticket: string): string | undefined;
}

function createBackgroundCache<T>(read: (key: string) => Promise<T>, now: () => Date, onError: (error: unknown) => void): (key: string) => T | undefined {
  const held = new Map<string, CachedValue<T>>();
  const reading = new Set<string>();

  async function refresh(key: string): Promise<void> {
    reading.add(key);
    try {
      held.set(key, { value: await read(key), atMs: now().getTime() });
    } catch (error) {
      reportSafely(onError, error);
    } finally {
      reading.delete(key);
    }
  }

  return (key) => {
    const entry = held.get(key);
    const fresh = entry !== undefined && now().getTime() - entry.atMs < STATUS_TTL_MS;
    if (!fresh && !reading.has(key)) void refresh(key);
    return entry?.value;
  };
}

export function createTicketStatusCache(
  read: (ticket: string) => Promise<TicketState>,
  now: () => Date,
  onError: (error: unknown) => void,
): TicketStatusCache {
  const statusOf = createBackgroundCache(async (ticket) => (await read(ticket)).ticket.status, now, onError);
  return { statusOf };
}

export function createBlockedTicketCache(
  listBlocked: () => Promise<readonly { id: string }[]>,
  now: () => Date,
  onError: (error: unknown) => void,
): TicketStatusCache {
  const blockedTickets = createBackgroundCache(async () => new Set((await listBlocked()).map((ticket) => ticket.id)), now, onError);
  return { statusOf: (ticket) => (blockedTickets(BLOCKED)?.has(ticket) === true ? BLOCKED : undefined) };
}
