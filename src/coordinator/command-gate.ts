import type { DatabaseSync } from 'node:sqlite';
import type { NewEvent } from '../store/events.js';
import { isHeavyCommand } from './heavy-command.js';

export interface CommandSample {
  key: string;
  runId: string;
  rssBytes: number;
  ageMs: number;
}

export interface MemorySample {
  capBytes: number;
  totalBytes: number;
  releaseTestBytes: number;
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
const LONG_LIVED_MS = 10 * 60_000;
const HISTORY_COMMANDS = 20;
const PEAK_QUANTILE = 0.9;
const MAX_OUTSTANDING_PER_RUN = 4;
const COMMAND_MEMORY_KIND = 'command_memory';

export function commandGateMaxWaitMs(commandMaxMinutes: number): number {
  return commandMaxMinutes * 60_000;
}

function highPeak(values: number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * PEAK_QUANTILE) - 1];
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
    if (sample === undefined) return true;
    const perCommand = this.pastPeakBytes();
    if (this.grants.length === 0) return perCommand === undefined || !this.waitingMakesRoom(runId, sample, perCommand);
    if (perCommand === undefined) return this.grants.every((grant) => grant.runId === runId);
    return sample.totalBytes + this.stillToGrow(perCommand) + perCommand <= sample.capBytes;
  }

  private waitingMakesRoom(runId: string, sample: MemorySample, perCommand: number): boolean {
    const over = sample.totalBytes + perCommand - sample.capBytes;
    const ending = sample.commands.filter((command) => command.runId !== runId && command.rssBytes >= HEAVY_MIN_BYTES && command.ageMs < LONG_LIVED_MS);
    return over > 0 && over <= ending.reduce((sum, command) => sum + command.rssBytes, sample.releaseTestBytes);
  }

  private stillToGrow(perCommand: number): number {
    return this.grants.reduce((sum, grant) => sum + Math.max(0, perCommand - grant.rssBytes), 0);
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
    const peak = highPeak(rows.map((row) => Number(row['peak'])));
    return peak === undefined ? undefined : peak * MIB;
  }
}
