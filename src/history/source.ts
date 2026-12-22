import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchHistoryReader } from '../clients/workbench.js';
import { historyFeed } from './feed.js';
import { flowOf } from './flow.js';
import type { HistoryFeed } from './feed.js';
import { doneTaskFromJson, taskEventFromJson } from './records.js';
import { notChanges, shippedChanges } from './shipped.js';
import type { BullpenRecords } from './shipped.js';

/** The history is daily; an hourly rebuild keeps today's changes close enough. */
const REFRESH_MS = 60 * 60 * 1000;
/** After a failed rebuild, wait this long, doubling with each further failure up to REFRESH_MS. */
const RETRY_MS = 60 * 1000;

export interface HistorySourceDeps {
  db: DatabaseSync;
  workbench: WorkbenchHistoryReader;
  timeZone: string;
  now(): Date;
  onError(error: unknown): void;
}

function bullpenRecords(db: DatabaseSync): BullpenRecords {
  const runCosts = new Map<string, (number | null)[]>();
  for (const row of db.prepare('SELECT ticket, cost_usd, cost_complete FROM runs').all()) {
    const ticket = String(row['ticket']);
    // A complete run with no cost started no attempt, so it spent nothing.
    const reported = typeof row['cost_usd'] === 'number' ? row['cost_usd'] : 0;
    const cost = row['cost_complete'] === 1 ? reported : null;
    runCosts.set(ticket, [...(runCosts.get(ticket) ?? []), cost]);
  }
  const starts = db.prepare('SELECT DISTINCT ticket FROM ticket_starts').all();
  return { runCosts, startApprovals: new Set(starts.map((row) => String(row['ticket']))) };
}

/**
 * Holds the last built feed. Reading it never waits: a stale one starts a rebuild in the background and the old feed
 * (undefined before the first build) is returned.
 */
export class HistorySource {
  private feed: HistoryFeed | undefined;
  private nextBuildMs = 0;
  private failures = 0;
  private building: Promise<void> | undefined;

  constructor(private readonly deps: HistorySourceDeps) {}

  read(): HistoryFeed | undefined {
    if (this.deps.now().getTime() >= this.nextBuildMs) void this.refresh();
    return this.feed;
  }

  /** Like `read`, but with no feed yet it waits for the first build (or the next retry it is due); undefined while that fails. */
  async current(): Promise<HistoryFeed | undefined> {
    const due = this.building !== undefined || this.deps.now().getTime() >= this.nextBuildMs;
    if (this.feed === undefined && due) await this.refresh();
    return this.read();
  }

  /** Rebuilds the feed, or joins the rebuild already running. Never rejects: failures go to `onError`. */
  refresh(): Promise<void> {
    this.building ??= this.build().finally(() => {
      this.building = undefined;
    });
    return this.building;
  }

  private async build(): Promise<void> {
    try {
      const [rawTasks, rawEvents] = await Promise.all([this.deps.workbench.listDoneTasks(), this.deps.workbench.listEvents()]);
      const tasks = rawTasks.flatMap((raw) => doneTaskFromJson(raw) ?? []);
      const events = rawEvents.flatMap((raw) => taskEventFromJson(raw) ?? []);
      const now = this.deps.now();
      const flow = flowOf(events, notChanges(tasks), now);
      this.feed = historyFeed(shippedChanges(tasks, events, bullpenRecords(this.deps.db)), flow, now, this.deps.timeZone);
      this.nextBuildMs = now.getTime() + REFRESH_MS;
      this.failures = 0;
    } catch (error) {
      this.nextBuildMs = this.deps.now().getTime() + Math.min(RETRY_MS * 2 ** this.failures, REFRESH_MS);
      this.failures += 1;
      this.deps.onError(error);
    }
  }
}
