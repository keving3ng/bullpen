import type { WebEvent } from './events.js';

/** Events kept in the browser: enough for the recent list and a coordinator's last events. */
export const EVENT_LOG_CAPACITY = 1_000;

/** The browser's copy of recent events, keyed by id so replay, catch-up and the live stream never duplicate. */
export class EventLog {
  private readonly byId = new Map<number, WebEvent>();

  /** Adds events not seen before; returns how many were new. Drops the oldest beyond the capacity. */
  add(events: readonly WebEvent[]): number {
    let added = 0;
    for (const event of events) {
      if (this.byId.has(event.id)) continue;
      this.byId.set(event.id, event);
      added += 1;
    }
    if (added > 0) this.trim();
    return added;
  }

  has(id: number): boolean {
    return this.byId.has(id);
  }

  /** The highest id held, or 0 when empty. */
  maxId(): number {
    let max = 0;
    for (const id of this.byId.keys()) max = Math.max(max, id);
    return max;
  }

  /** The newest `count` events, newest first. */
  newest(count: number): WebEvent[] {
    return this.sortedDescending().slice(0, count);
  }

  /** The newest `count` events for one ticket, newest first. */
  newestForTicket(ticket: string, count: number): WebEvent[] {
    return this.sortedDescending().filter((event) => event.ticket === ticket).slice(0, count);
  }

  private sortedDescending(): WebEvent[] {
    return [...this.byId.values()].sort((a, b) => b.id - a.id);
  }

  private trim(): void {
    const excess = this.byId.size - EVENT_LOG_CAPACITY;
    if (excess <= 0) return;
    const oldest = [...this.byId.keys()].sort((a, b) => a - b).slice(0, excess);
    for (const id of oldest) this.byId.delete(id);
  }
}
