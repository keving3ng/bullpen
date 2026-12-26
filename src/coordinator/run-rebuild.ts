import { z } from 'zod';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import { readRunState } from '../store/run-state.js';
import type { SavedAttempt } from '../store/run-state.js';
import { attemptsFailedDecision, budgetSpentDecision, creditDecision, judgeAttempt, limitDecision, MAX_ATTEMPTS, needsModelRetry, passFromRead, savedSnapshot, visualDecision } from './attempt-verdict.js';
import type { AttemptVerdict, ModelPass, ResultRules, ResultSnapshot } from './attempt-verdict.js';
import type { Decision, Termination } from './finalize.js';
import type { FoldTarget, LineSink } from './line-fold.js';
import type { CoordinatorResult } from './result.js';
import { readRunFact } from './run-facts.js';
import type { RunFactValue } from './run-facts.js';
import { replayAttempt } from './run-replay.js';
import type { ReplayContext, ReplayDeps } from './run-replay.js';
import type { RunOutcome } from './stream.js';

export interface RebuildInput {
  context: Omit<ReplayContext, 'model' | 'ending'>;
  rules: ResultRules;
  targetFor: (budgetUsd: number | undefined) => FoldTarget;
  agentRunOf: (attempt: number) => string | undefined;
  resultLeftOnDisk: () => ResultSnapshot | undefined;
}

export type Rebuilt =
  | { kind: 'decided'; decision: Decision; attempts: AttemptVerdict['kind'][]; result: CoordinatorResult | undefined }
  | { kind: 'pending'; pass: number; passAttempt: number; lastError: string; attempts: AttemptVerdict['kind'][] }
  | { kind: 'unresolved'; why: string };

interface Progress {
  pass: number;
  passAttempt: number;
  lastError: string;
  restartPending: boolean;
  decision: Decision | undefined;
  result: CoordinatorResult | undefined;
  attempts: AttemptVerdict['kind'][];
}

interface Rebuild {
  deps: ReplayDeps;
  input: RebuildInput;
  sink: LineSink;
  target: FoldTarget;
  overflow: RunFactValue<'overflow'>;
}

class Unresolved extends Error {}

const SAVED_TERMINATION = z.looseObject({ kind: z.enum(['lost_claim', 'stopped', 'timed_out', 'requeued', RELEASE_STOP_OUTCOME, 'healing_blocked']) });

function replayed(rebuild: Rebuild, saved: SavedAttempt): RunOutcome {
  const agentRunId = rebuild.input.agentRunOf(saved.attempt);
  if (agentRunId === undefined) throw new Unresolved(`attempt ${saved.attempt} has no saved records`);
  rebuild.target.visualSwitch = undefined;
  const context = { ...rebuild.input.context, model: saved.model, ending: false };
  const attempt = { agentRunId, grantedUsd: saved.grantedUsd, offSubscription: rebuild.overflow !== null };
  const outcome = replayAttempt(rebuild.deps, rebuild.target, context, attempt, rebuild.sink);
  if (outcome === undefined) throw new Unresolved(`attempt ${saved.attempt} has no readable exit record`);
  return outcome;
}

function snapshotOf(rebuild: Rebuild, saved: SavedAttempt, isLast: boolean): ResultSnapshot {
  const snapshot = savedSnapshot(saved.result) ?? (isLast && saved.result === undefined ? rebuild.input.resultLeftOnDisk() : undefined);
  if (snapshot === undefined) throw new Unresolved(`the result attempt ${saved.attempt} left was not saved`);
  return snapshot;
}

function endPass(progress: Progress, pass: ModelPass, model: string): void {
  if (progress.pass === 1 && needsModelRetry(pass, model)) {
    Object.assign(progress, { pass: 2, passAttempt: 1, lastError: '' });
    return;
  }
  progress.decision = pass.decision;
}

function stopIfBudgetSpent(rebuild: Rebuild, progress: Progress): void {
  if (progress.decision !== undefined || !rebuild.target.usage.isBudgetSpent()) return;
  progress.decision = budgetSpentDecision(rebuild.overflow?.budgetUsd ?? 0, progress.lastError);
}

function countFailure(progress: Progress, message: string, model: string): void {
  progress.lastError = message;
  if (progress.passAttempt < MAX_ATTEMPTS) {
    progress.passAttempt += 1;
    return;
  }
  endPass(progress, { decision: attemptsFailedDecision(message), modelFixable: false }, model);
}

function advance(rebuild: Rebuild, progress: Progress, verdict: AttemptVerdict, read: ResultSnapshot['read'], model: string): void {
  const offSubscription = rebuild.overflow?.provider;
  if (verdict.kind === 'restart') {
    progress.restartPending = false;
    return;
  }
  if (verdict.kind === 'failed') return countFailure(progress, verdict.message, model);
  if (verdict.kind === 'finished') {
    progress.result = read.result;
    return endPass(progress, passFromRead(read, rebuild.input.rules), model);
  }
  if (verdict.kind === 'visual') return endPass(progress, visualDecision(verdict.path), model);
  if (verdict.kind === 'terminated') progress.decision = verdict.termination;
  if (verdict.kind === 'limit_hit') progress.decision = limitDecision(offSubscription, verdict.resetsAt);
  if (verdict.kind === 'credit_exhausted') progress.decision = creditDecision(verdict.provider);
}

function judge(rebuild: Rebuild, progress: Progress, saved: SavedAttempt, isLast: boolean): void {
  if (progress.decision !== undefined) throw new Unresolved(`attempt ${saved.attempt} was saved after the run was decided`);
  if (saved.pass !== progress.pass || saved.passAttempt !== progress.passAttempt || saved.earlierResultLeft === undefined) {
    throw new Unresolved(`attempt ${saved.attempt} does not follow from the attempts before it`);
  }
  const outcome = replayed(rebuild, saved);
  const snapshot = snapshotOf(rebuild, saved, isLast);
  progress.restartPending ||= saved.restarted;
  const verdict = judgeAttempt({
    outcome,
    termination: undefined,
    visualSwitch: rebuild.target.visualSwitch,
    earlierResultLeft: saved.earlierResultLeft,
    resultLineSeen: rebuild.target.usage.attemptResultSeen,
    restarted: progress.restartPending,
    offSubscription: rebuild.overflow?.provider,
    resultExists: () => snapshot.exists,
    resultReadable: () => snapshot.read.result !== undefined,
  });
  progress.attempts.push(verdict.kind);
  advance(rebuild, progress, verdict, snapshot.read, saved.model);
  stopIfBudgetSpent(rebuild, progress);
}

function endedEarly(rebuild: Rebuild, attempts: SavedAttempt[], saved: unknown): Rebuilt {
  const parsed = SAVED_TERMINATION.safeParse(saved);
  if (!parsed.success) throw new Unresolved('the saved termination cannot be read');
  const termination = parsed.data as Termination;
  for (const saved of attempts) replayed(rebuild, saved);
  return { kind: 'decided', decision: termination, attempts: [], result: undefined };
}

function rebuildFrom(rebuild: Rebuild, runId: string): Rebuilt {
  const { attempts, termination } = readRunState(rebuild.deps.db, runId);
  const ended = readRunFact(rebuild.deps.db, runId, 'coordinatorDecision');
  if (attempts.some((saved, index) => saved.attempt !== index + 1)) throw new Unresolved('a saved attempt is missing');
  if (attempts.length === 0 && ended.known) return { kind: 'decided', decision: ended.value as Decision, attempts: [], result: undefined };
  if (termination !== undefined && !ended.known) return endedEarly(rebuild, attempts, termination);
  const progress: Progress = { pass: 1, passAttempt: 1, lastError: '', restartPending: false, decision: undefined, result: undefined, attempts: [] };
  for (const [index, saved] of attempts.entries()) judge(rebuild, progress, saved, index === attempts.length - 1);
  const { decision, result, pass, passAttempt, lastError } = progress;
  if (decision === undefined) return { kind: 'pending', pass, passAttempt, lastError, attempts: progress.attempts };
  return { kind: 'decided', decision, attempts: progress.attempts, result };
}

export function rebuildRun(deps: ReplayDeps, input: RebuildInput, sink: LineSink): Rebuilt {
  const { runId } = input.context;
  const overflow = readRunFact(deps.db, runId, 'overflow');
  if (!overflow.known) return { kind: 'unresolved', why: overflow.why };
  const target = input.targetFor(overflow.value?.budgetUsd);
  try {
    return rebuildFrom({ deps, input, sink, target, overflow: overflow.value }, runId);
  } catch (error) {
    if (error instanceof Unresolved) return { kind: 'unresolved', why: error.message };
    throw error;
  }
}
