import type { DatabaseSync } from 'node:sqlite';
import type { NewEvent } from '../store/events.js';
import { isHeavyCommand } from './heavy-command.js';

export interface CommandSample {
  key: string;
  runId: string;
  rssBytes: number;
}

export interface MemorySample {
  capBytes: number;
  totalBytes: number;
  commands: readonly CommandSample[];
}

export interface CommandGateDeps {
  db: DatabaseSync;
  record: (event: NewEvent) => void;
  maxWaitMs: number;
  now?: () => number;
}

interface Grant {
  runId: string;
  grantedAt: number;
  waitedMs: number;
  earlier: ReadonlySet<string>;
  key?: string;
  rssBytes: number;
  peakBytes: number;
}

interface Waiter {
  runId: string;
  since: number;
  deadline: AbortSignal;
  proceed: () => void;
}

const MIB = 1024 * 1024;
const HEAVY_MIN_BYTES = 128 * MIB;
const GRANT_START_MS = 30_000;
const HISTORY_COMMANDS = 20;
const MAX_OUTSTANDING_PER_RUN = 4;
const COMMAND_MEMORY_KIND = 'command_memory';

function median(values: number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const low = sorted[Math.floor((sorted.length - 1) / 2)];
  const high = sorted[Math.ceil((sorted.length - 1) / 2)];
  return low === undefined || high === undefined ? undefined : (low + high) / 2;
}

export class CommandGate {
  private sample: MemorySample | undefined;
  private grants: Grant[] = [];
  private readonly waiters = new Set<Waiter>();
  private readonly now: () => number;

  constructor(private readonly deps: CommandGateDeps) {
    this.now = deps.now ?? Date.now;
  }

  acquire(runId: string, command: string, abandoned: AbortSignal): Promise<void> {
    if (!isHeavyCommand(command) || abandoned.aborted || this.waitingFor(runId) >= MAX_OUTSTANDING_PER_RUN) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter: Waiter = { runId, since: this.now(), deadline: AbortSignal.timeout(this.deps.maxWaitMs), proceed: resolve };
      this.waiters.add(waiter);
      waiter.deadline.addEventListener('abort', () => this.grant(waiter), { once: true });
      abandoned.addEventListener('abort', () => {
        this.waiters.delete(waiter);
        resolve();
      }, { once: true });
      this.pump();
    });
  }

  isWaiting(runId: string): boolean {
    return this.waitingFor(runId) > 0;
  }

  observe(sample: MemorySample): void {
    this.sample = sample;
    const bound = new Set(this.grants.flatMap((grant) => (grant.key === undefined ? [] : [grant.key])));
    const finished: Grant[] = [];
    this.grants = this.grants.filter((grant) => {
      const going = this.follow(grant, sample, bound);
      if (!going && grant.key !== undefined) finished.push(grant);
      return going;
    });
    try {
      for (const grant of finished) this.recordPeak(grant);
    } finally {
      this.pump();
    }
  }

  private waitingFor(runId: string): number {
    return [...this.waiters].filter((waiter) => waiter.runId === runId).length;
  }

  private heldBy(runId: string): number {
    return this.grants.filter((grant) => grant.runId === runId).length;
  }

  private follow(grant: Grant, sample: MemorySample, bound: Set<string>): boolean {
    const command = grant.key === undefined
      ? sample.commands.find((each) => each.runId === grant.runId && each.rssBytes >= HEAVY_MIN_BYTES && !grant.earlier.has(each.key) && !bound.has(each.key))
      : sample.commands.find((each) => each.key === grant.key);
    if (command === undefined) return grant.key === undefined && this.now() - grant.grantedAt < GRANT_START_MS;
    bound.add(command.key);
    grant.key = command.key;
    grant.rssBytes = command.rssBytes;
    grant.peakBytes = Math.max(grant.peakBytes, command.rssBytes);
    return true;
  }

  private recordPeak(grant: Grant): void {
    this.deps.record({ actor: 'bullpen', kind: COMMAND_MEMORY_KIND, payload: { runId: grant.runId, peakMiB: Math.round(grant.peakBytes / MIB), waitedMs: grant.waitedMs } });
  }

  private pump(): void {
    for (const waiter of this.waiters) {
      if (this.fits(waiter.runId)) this.grant(waiter);
    }
  }

  private fits(runId: string): boolean {
    if (this.heldBy(runId) >= MAX_OUTSTANDING_PER_RUN) return false;
    const sample = this.sample;
    if (sample === undefined || this.grants.every((grant) => grant.runId === runId)) return true;
    const perCommand = this.pastPeakBytes();
    if (perCommand === undefined) return false;
    return sample.totalBytes + this.stillToGrow(perCommand) + perCommand <= sample.capBytes;
  }

  private stillToGrow(perCommand: number): number {
    const starting = new Set(this.grants.filter((grant) => grant.key === undefined).map((grant) => grant.runId));
    const running = this.grants.filter((grant) => grant.key !== undefined);
    return running.reduce((sum, grant) => sum + Math.max(0, perCommand - grant.rssBytes), starting.size * perCommand);
  }

  private grant(waiter: Waiter): void {
    if (!this.waiters.delete(waiter)) return;
    if (this.heldBy(waiter.runId) < MAX_OUTSTANDING_PER_RUN) {
      const earlier = new Set((this.sample?.commands ?? []).filter((command) => command.runId === waiter.runId).map((command) => command.key));
      this.grants.push({ runId: waiter.runId, grantedAt: this.now(), waitedMs: this.now() - waiter.since, earlier, rssBytes: 0, peakBytes: 0 });
    }
    waiter.proceed();
  }

  private pastPeakBytes(): number | undefined {
    const rows = this.deps.db
      .prepare("SELECT json_extract(payload, '$.peakMiB') AS peak FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?")
      .all(COMMAND_MEMORY_KIND, HISTORY_COMMANDS);
    const peak = median(rows.map((row) => Number(row['peak'])));
    return peak === undefined ? undefined : peak * MIB;
  }
}
