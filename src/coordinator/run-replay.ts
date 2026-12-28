import type { DatabaseSync } from 'node:sqlite';
import { ZodError } from 'zod';
import { errorMessage } from '../errors.js';
import { listStoredAgentRecords, readThroughOf, saveReadThrough } from '../store/agent-runs.js';
import type { Redactor } from '../store/redact.js';
import { inTransaction } from '../store/transaction.js';
import { exitOutcome, foldAttemptEnd, foldLine, recordRunContext } from './line-fold.js';
import type { FoldContext, FoldTarget, LineSink } from './line-fold.js';
import { agentRecordSchema } from './reporter/contract.js';
import type { AgentRecord } from './reporter/contract.js';
import { OutcomeTracker } from './stream.js';
import type { RunOutcome } from './stream.js';

export interface ReplayDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
}

export type ReplayContext = Pick<FoldContext, 'runId' | 'project' | 'activeRuns' | 'model' | 'visualAllowed' | 'ending'>;

export interface SavedAgentAttempt {
  agentRunId: string;
  grantedUsd: number | undefined;
  offSubscription: boolean;
}

interface Replay {
  deps: ReplayDeps;
  target: FoldTarget;
  context: ReplayContext;
  attempt: SavedAgentAttempt;
  tracker: OutcomeTracker;
  readThrough: number;
}

type StoredRecord = ReturnType<typeof listStoredAgentRecords>[number];

const ALREADY_APPLIED: LineSink = { event: () => {}, notice: () => {}, visualEdit: () => {}, readings: () => {}, checkpoint: () => {} };
const SQLITE_PRIMARY_CODES = 256;
const TRANSIENT_SQLITE_CODES: ReadonlySet<number> = new Set([5, 6, 10, 13]);

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false;
  return TRANSIENT_SQLITE_CODES.has(error.errcode % SQLITE_PRIMARY_CODES);
}

function parsedRecord(json: string): AgentRecord | undefined {
  try {
    return agentRecordSchema.parse(JSON.parse(json));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) return undefined;
    throw error;
  }
}

function apply(replay: Replay, stored: StoredRecord, sink: LineSink): RunOutcome | undefined {
  const { target, context, attempt, tracker } = replay;
  const record = agentRecordSchema.parse(JSON.parse(stored.json));
  const atMs = stored.receivedAt === undefined ? replay.deps.now().getTime() : Date.parse(stored.receivedAt);
  if (record.kind === 'exit') {
    foldAttemptEnd(target, attempt.grantedUsd, record.spawnError === undefined);
    if (record.spawnError === undefined) recordRunContext(target.usage.firstCall.close(), context.runId, sink);
    return exitOutcome({ ...record, spawnError: record.spawnError }, tracker, { runId: context.runId, offSubscription: attempt.offSubscription }, sink);
  }
  if (record.text.trim() === '') return undefined;
  const redact = (text: string): string => replay.deps.redactor.redact(text);
  target.lastOutputAtMs = atMs;
  foldLine(target, tracker, { ...context, atMs, checkoutDir: undefined, redact }, redact(record.text), sink);
  return undefined;
}

function warnNotReplayed(replay: Replay, seq: number, error: unknown, sink: LineSink): void {
  const message = replay.deps.redactor.redact(`saved coordinator record ${seq} not replayed: ${errorMessage(error)}`);
  sink.notice('warn', { runId: replay.context.runId, stage: 'record_line', message });
}

function keepingOtherEvents(replay: Replay, seq: number, sink: LineSink): LineSink {
  const event: LineSink['event'] = (parsed) => {
    try {
      sink.event(parsed);
    } catch (error) {
      if (isTransient(error)) throw error;
      warnNotReplayed(replay, seq, error, sink);
    }
  };
  return { ...sink, event };
}

function skipRecord(replay: Replay, seq: number, error: unknown, sink: LineSink): void {
  inTransaction(replay.deps.db, () => {
    warnNotReplayed(replay, seq, error, sink);
    saveReadThrough(replay.deps.db, replay.attempt.agentRunId, seq);
  });
}

function applyOnce(replay: Replay, stored: StoredRecord, sink: LineSink): RunOutcome | undefined {
  const applied = stored.seq <= replay.readThrough;
  try {
    if (applied) return apply(replay, stored, ALREADY_APPLIED);
    return inTransaction(replay.deps.db, () => {
      const outcome = apply(replay, stored, keepingOtherEvents(replay, stored.seq, sink));
      saveReadThrough(replay.deps.db, replay.attempt.agentRunId, stored.seq);
      return outcome;
    });
  } catch (error) {
    if (isTransient(error)) throw error;
    if (!applied) skipRecord(replay, stored.seq, error, sink);
    return undefined;
  }
}

function couldNotStart({ json }: StoredRecord): boolean {
  const record = parsedRecord(json);
  return record?.kind === 'exit' && record.spawnError !== undefined;
}

export function replayAttempt(deps: ReplayDeps, target: FoldTarget, context: ReplayContext, attempt: SavedAgentAttempt, sink: LineSink): RunOutcome | undefined {
  const records = listStoredAgentRecords(deps.db, attempt.agentRunId);
  const replay: Replay = { deps, target, context, attempt, tracker: new OutcomeTracker(), readThrough: readThroughOf(deps.db, attempt.agentRunId) };
  target.usage.beginAttempt(context.model ?? null);
  if (!records.some(couldNotStart)) {
    target.usage.countStart();
    target.usage.markCostOpen();
  }
  let outcome: RunOutcome | undefined;
  for (const stored of records) outcome = applyOnce(replay, stored, sink) ?? outcome;
  return outcome;
}
