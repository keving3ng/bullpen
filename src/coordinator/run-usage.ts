import type { DatabaseSync } from 'node:sqlite';
import { remainingRunBudgetUsd } from '../usage/overflow.js';
import type { WindowReading } from '../usage/readings.js';
import { AttemptUsageMeter, NO_USAGE_FLOOR_USD } from '../usage/token-cost.js';
import { unknownUsage, usageRowKey } from '../usage/usage-rows.js';
import type { UsageFlag, UsageRowSink } from '../usage/usage-rows.js';
import { FirstCall } from './first-call.js';
import { costFact } from './run-diagnostic.js';
import type { RunDiagnostic } from './run-diagnostic.js';
import type { RunTally } from './run-report.js';
import type { ParsedLine, ResultTokens } from './stream.js';

export interface RunUsageDeps {
  db: DatabaseSync;
  usageRows: Pick<UsageRowSink, 'record'> | undefined;
  now: () => Date;
}

export interface RunUsageSubject {
  runId: string;
  ticketId: string;
  budgetUsd: number | undefined;
}

interface AttemptUsage {
  chosenModel: string | null;
  resultSeen: boolean;
  costUsd: number | undefined;
  sessionId: string | undefined;
  tokens: ResultTokens | undefined;
  meter: AttemptUsageMeter;
}

function newAttempt(chosenModel: string | null): AttemptUsage {
  return { chosenModel, resultSeen: false, costUsd: undefined, sessionId: undefined, tokens: undefined, meter: new AttemptUsageMeter() };
}

export class RunUsage {
  readonly firstCall = new FirstCall();
  private attempt = newAttempt(null);
  private started = 0;
  private chargedUsd = 0;
  private reportedUsd: number | undefined;
  private costMissing = false;
  private turns = 0;
  private toolCalls = 0;
  private firstFiveHour: number | undefined;
  private lastFiveHour: number | undefined;

  constructor(private readonly deps: RunUsageDeps, private readonly run: RunUsageSubject) {}

  get attemptsStarted(): number {
    return this.started;
  }

  get attemptResultSeen(): boolean {
    return this.attempt.resultSeen;
  }

  get spentUsd(): number {
    return this.chargedUsd;
  }

  remainingBudgetUsd(): number | undefined {
    return this.run.budgetUsd === undefined ? undefined : remainingRunBudgetUsd(this.run.budgetUsd, this.chargedUsd);
  }

  isBudgetSpent(): boolean {
    const remaining = this.remainingBudgetUsd();
    return remaining !== undefined && remaining <= 0;
  }

  beginAttempt(chosenModel: string | null): void {
    this.attempt = newAttempt(chosenModel);
  }

  countStart(): void {
    this.started += 1;
  }

  markCostOpen(): void {
    this.deps.db.prepare('UPDATE runs SET cost_complete = 0 WHERE id = ?').run(this.run.runId);
  }

  observeLine(parsed: ParsedLine): void {
    const { attempt } = this;
    if (parsed.assistantUsage !== undefined) attempt.meter.observe(parsed.assistantUsage);
    if (attempt.sessionId === undefined && parsed.sessionId !== undefined) {
      attempt.sessionId = parsed.sessionId;
      this.recordRow(false);
    }
    this.toolCalls += parsed.events.filter((event) => event.kind === 'tool_use').length;
    if (parsed.result !== undefined && !attempt.resultSeen) {
      this.turns += parsed.result.numTurns ?? 0;
      attempt.resultSeen = true;
      attempt.costUsd = parsed.result.costUsd;
      attempt.tokens = parsed.result.tokens;
    }
  }

  observeReadings(readings: readonly WindowReading[]): void {
    const fiveHour = readings.find((reading) => reading.window === 'five_hour');
    if (fiveHour === undefined) return;
    this.firstFiveHour ??= fiveHour.utilization;
    this.lastFiveHour = fiveHour.utilization;
  }

  chargeAttempt(grantedUsd: number | undefined, started: boolean): void {
    if (grantedUsd !== undefined && started) {
      const estimated = Math.min(grantedUsd, this.attempt.meter.estimateUsd() ?? NO_USAGE_FLOOR_USD);
      this.chargedUsd += this.attempt.costUsd ?? estimated;
    }
    this.recordRow(true);
  }

  recordCost(started: boolean): void {
    const { costUsd } = this.attempt;
    if (costUsd !== undefined) {
      this.reportedUsd = (this.reportedUsd ?? 0) + costUsd;
      this.deps.db.prepare('UPDATE runs SET cost_usd = ? WHERE id = ?').run(this.reportedUsd, this.run.runId);
    }
    if (!started) return;
    this.costMissing ||= costUsd === undefined;
    this.deps.db.prepare('UPDATE runs SET cost_complete = ? WHERE id = ?').run(this.costMissing ? 0 : 1, this.run.runId);
  }

  recordDelta(): void {
    if (this.firstFiveHour === undefined || this.lastFiveHour === undefined) return;
    const delta = this.lastFiveHour - this.firstFiveHour;
    this.deps.db.prepare('UPDATE runs SET usage_delta = ? WHERE id = ?').run(delta < 0 ? null : delta, this.run.runId);
  }

  tally(): RunTally {
    return { turns: this.turns, toolCalls: this.toolCalls, atMs: this.deps.now().getTime() };
  }

  costFact(): RunDiagnostic['costUsd'] {
    return costFact(this.reportedUsd, this.costMissing, this.started);
  }

  private recordRow(ended: boolean): void {
    const { attempt } = this;
    const { sessionId } = attempt;
    if (this.deps.usageRows === undefined || sessionId === undefined) return;
    const { runId, ticketId } = this.run;
    const row = {
      key: usageRowKey(sessionId, ticketId), sessionId, ticketId, source: 'coordinator' as const,
      runId, attempt: this.started, chosenModel: attempt.chosenModel, recordedAt: this.deps.now().toISOString(),
    };
    if (!ended) {
      this.deps.usageRows.record({ ...row, ...unknownUsage(), flags: [] });
      return;
    }
    const estimatedCostUsd = attempt.costUsd ?? attempt.meter.estimateUsd() ?? null;
    const measured = attempt.tokens;
    if (measured !== undefined) {
      this.deps.usageRows.record({
        ...row,
        model: measured.models.length === 0 ? null : measured.models.join(','),
        inputTokens: measured.inputTokens, outputTokens: measured.outputTokens,
        cacheReadTokens: measured.cacheReadTokens, cacheWriteTokens: measured.cacheWriteTokens,
        estimatedCostUsd,
        modelUsage: Object.keys(measured.byModel).length === 0 ? null : measured.byModel,
        flags: [],
      });
      return;
    }
    const streamed = attempt.meter.tokens();
    const flags: UsageFlag[] = [...(attempt.resultSeen ? [] : ['interrupted' as const]), ...(streamed === undefined ? [] : ['output_placeholder' as const])];
    this.deps.usageRows.record({
      ...row, ...unknownUsage(), flags, estimatedCostUsd,
      ...(streamed === undefined ? {} : {
        model: Object.keys(streamed.byModel).join(','),
        inputTokens: streamed.inputTokens, cacheReadTokens: streamed.cacheReadTokens, cacheWriteTokens: streamed.cacheWriteTokens,
        modelUsage: streamed.byModel,
      }),
    });
  }
}
