import type { WebEvent } from './events.js';

export const EVENT_LOG_CAPACITY = 1_000;
const UNLISTED_KINDS: ReadonlySet<string> = new Set(['tool_end']);

export class EventLog {
  private readonly byId = new Map<number, WebEvent>();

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

  maxId(): number {
    let max = 0;
    for (const id of this.byId.keys()) max = Math.max(max, id);
    return max;
  }

  newest(count: number): WebEvent[] {
    return this.sortedDescending().slice(0, count);
  }

  newestForTicket(ticket: string, count: number): WebEvent[] {
    return this.sortedDescending().filter((event) => event.ticket === ticket).slice(0, count);
  }

  private sortedDescending(): WebEvent[] {
    return [...this.byId.values()].filter((event) => !UNLISTED_KINDS.has(event.kind)).sort((a, b) => b.id - a.id);
  }

  private trim(): void {
    const excess = this.byId.size - EVENT_LOG_CAPACITY;
    if (excess <= 0) return;
    const oldest = [...this.byId.keys()].sort((a, b) => a - b).slice(0, excess);
    for (const id of oldest) this.byId.delete(id);
  }
}
