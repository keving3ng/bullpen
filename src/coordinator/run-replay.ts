import type { DatabaseSync } from 'node:sqlite';
import { listStoredAgentRecords, readThroughOf, saveReadThrough } from '../store/agent-runs.js';
import type { Redactor } from '../store/redact.js';
import { inTransaction } from '../store/transaction.js';
import { exitOutcome, foldAttemptEnd, foldLine } from './line-fold.js';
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

export type ReplayContext = Pick<FoldContext, 'runId' | 'project' | 'activeRuns' | 'model' | 'ending'>;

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

interface TimedRecord {
  record: AgentRecord;
  atMs: number;
}

const ALREADY_APPLIED: LineSink = { event: () => {}, notice: () => {}, visualEdit: () => {}, readings: () => {}, checkpoint: () => {} };

function recordsOf(deps: ReplayDeps, agentRunId: string): TimedRecord[] {
  return listStoredAgentRecords(deps.db, agentRunId).map(({ json, receivedAt }) => ({
    record: agentRecordSchema.parse(JSON.parse(json)),
    atMs: receivedAt === undefined ? deps.now().getTime() : Date.parse(receivedAt),
  }));
}

function apply(replay: Replay, { record, atMs }: TimedRecord, sink: LineSink): RunOutcome | undefined {
  const { target, context, attempt, tracker } = replay;
  if (record.kind === 'exit') {
    foldAttemptEnd(target, attempt.grantedUsd, record.spawnError === undefined);
    return exitOutcome({ ...record, spawnError: record.spawnError }, tracker, { runId: context.runId, offSubscription: attempt.offSubscription }, sink);
  }
  if (record.text.trim() === '') return undefined;
  const redact = (text: string): string => replay.deps.redactor.redact(text);
  target.lastOutputAtMs = atMs;
  foldLine(target, tracker, { ...context, atMs, checkoutDir: undefined, redact }, redact(record.text), sink);
  return undefined;
}

function applyOnce(replay: Replay, timed: TimedRecord, sink: LineSink): RunOutcome | undefined {
  const { seq } = timed.record;
  if (seq <= replay.readThrough) return apply(replay, timed, ALREADY_APPLIED);
  return inTransaction(replay.deps.db, () => {
    const outcome = apply(replay, timed, sink);
    saveReadThrough(replay.deps.db, replay.attempt.agentRunId, seq);
    return outcome;
  });
}

export function replayAttempt(deps: ReplayDeps, target: FoldTarget, context: ReplayContext, attempt: SavedAgentAttempt, sink: LineSink): RunOutcome | undefined {
  const records = recordsOf(deps, attempt.agentRunId);
  const replay: Replay = { deps, target, context, attempt, tracker: new OutcomeTracker(), readThrough: readThroughOf(deps.db, attempt.agentRunId) };
  target.usage.beginAttempt();
  if (!records.some(({ record }) => record.kind === 'exit' && record.spawnError !== undefined)) {
    target.usage.countStart();
    target.usage.markCostOpen();
  }
  let outcome: RunOutcome | undefined;
  for (const timed of records) outcome = applyOnce(replay, timed, sink) ?? outcome;
  return outcome;
}
