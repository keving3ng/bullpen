import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchHistoryReader } from '../clients/workbench.js';
import { historyFeed } from './feed.js';
import { flowOf } from './flow.js';
import type { HistoryFeed } from './feed.js';
import { doneTaskFromJson, taskEventFromJson } from './records.js';
import { notChanges, shippedChanges } from './shipped.js';
import { subjectsOf } from './subjects.js';
import type { Subject } from './subjects.js';
import type { BullpenRecords } from './shipped.js';

const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;

export interface HistorySourceDeps {
  db: DatabaseSync;
  workbench: WorkbenchHistoryReader;
  timeZone: string;
  now(): Date;
  onError(error: unknown): void;
}

export function bullpenRecords(db: DatabaseSync): BullpenRecords {
  const runCosts = new Map<string, (number | null)[]>();
  for (const row of db.prepare('SELECT ticket, cost_usd, cost_complete FROM runs').all()) {
    const ticket = String(row['ticket']);
    const reported = typeof row['cost_usd'] === 'number' ? row['cost_usd'] : 0;
    const cost = row['cost_complete'] === 1 ? reported : null;
    runCosts.set(ticket, [...(runCosts.get(ticket) ?? []), cost]);
  }
  const starts = db.prepare('SELECT DISTINCT ticket FROM ticket_starts').all();
  return { runCosts, startApprovals: new Set(starts.map((row) => String(row['ticket']))) };
}

export class HistorySource {
  private feed: HistoryFeed | undefined;
  private builtSubjects: ReadonlyMap<string, Subject> = new Map();
  private nextBuildMs = 0;
  private failures = 0;
  private building: Promise<void> | undefined;

  constructor(private readonly deps: HistorySourceDeps) {}

  read(): HistoryFeed | undefined {
    if (this.deps.now().getTime() >= this.nextBuildMs) void this.refresh();
    return this.feed;
  }

  subjects(): ReadonlyMap<string, Subject> {
    return this.builtSubjects;
  }

  async current(): Promise<HistoryFeed | undefined> {
    const due = this.building !== undefined || this.deps.now().getTime() >= this.nextBuildMs;
    if (this.feed === undefined && due) await this.refresh();
    return this.read();
  }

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
      this.builtSubjects = subjectsOf(tasks, events);
      this.nextBuildMs = now.getTime() + REFRESH_MS;
      this.failures = 0;
    } catch (error) {
      this.nextBuildMs = this.deps.now().getTime() + Math.min(RETRY_MS * 2 ** this.failures, REFRESH_MS);
      this.failures += 1;
      this.deps.onError(error);
    }
  }
}
