import type { DatabaseSync } from 'node:sqlite';
import type { NewEvent } from '../store/events.js';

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
const COMMAND_MEMORY_KIND = 'command_memory';

const HEAVY_COMMAND = new RegExp([
  String.raw`\b(npm|pnpm|yarn|bun)\s+(ci|install|test|t)\b`,
  String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?[\w:-]*(test|build|lint|typecheck|check|smoke|e2e)\b`,
  String.raw`\b(vitest|jest|playwright|tsc|eslint|knip|pytest|gradlew?|xcodebuild)\b`,
  String.raw`\b(cargo|go)\s+(test|build)\b`,
  String.raw`\b(next|vite|docker)\s+build\b`,
  String.raw`\bnode\s+(--\S+\s+)*--test\b`,
  String.raw`\bmake\s+[\w-]*(test|build)\b`,
].join('|'));

export function isHeavyCommand(command: string): boolean {
  return HEAVY_COMMAND.test(command);
}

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
    if (!isHeavyCommand(command) || abandoned.aborted) return Promise.resolve();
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
    return [...this.waiters].some((waiter) => waiter.runId === runId);
  }

  observe(sample: MemorySample): void {
    this.sample = sample;
    this.grants = this.grants.filter((grant) => this.follow(grant, sample));
    this.pump();
  }

  private follow(grant: Grant, sample: MemorySample): boolean {
    const bound = new Set(this.grants.map((each) => each.key));
    const command = grant.key === undefined
      ? sample.commands.find((each) => each.runId === grant.runId && each.rssBytes >= HEAVY_MIN_BYTES && !grant.earlier.has(each.key) && !bound.has(each.key))
      : sample.commands.find((each) => each.key === grant.key);
    if (command !== undefined) {
      grant.key = command.key;
      grant.rssBytes = command.rssBytes;
      grant.peakBytes = Math.max(grant.peakBytes, command.rssBytes);
      return true;
    }
    if (grant.key === undefined) return this.now() - grant.grantedAt < GRANT_START_MS;
    this.deps.record({ actor: 'bullpen', kind: COMMAND_MEMORY_KIND, payload: { runId: grant.runId, peakMiB: Math.round(grant.peakBytes / MIB), waitedMs: grant.waitedMs } });
    return false;
  }

  private pump(): void {
    for (const waiter of this.waiters) {
      if (this.fits(waiter.runId)) this.grant(waiter);
    }
  }

  private fits(runId: string): boolean {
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
    const earlier = new Set((this.sample?.commands ?? []).filter((command) => command.runId === waiter.runId).map((command) => command.key));
    this.grants.push({ runId: waiter.runId, grantedAt: this.now(), waitedMs: this.now() - waiter.since, earlier, rssBytes: 0, peakBytes: 0 });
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
