import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { deliveryModeOf } from '../config.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import { readRunState } from '../store/run-state.js';
import type { SavedAttempt, SavedRunState } from '../store/run-state.js';
import { attemptsFailedDecision, budgetSpentDecision, creditDecision, spendLimitDecision, judgeAttempt, limitDecision, MAX_ATTEMPTS, needsModelRetry, passFromRead, savedSnapshot, visualDecision } from './attempt-verdict.js';
import type { AttemptVerdict, ModelPass, ResultRules, ResultSnapshot } from './attempt-verdict.js';
import type { Decision, Termination } from './finalize.js';
import type { FoldTarget, LineSink } from './line-fold.js';
import type { CoordinatorResult } from './result.js';
import type { ResultFailure } from './run-diagnostic.js';
import { readRunFact } from './run-facts.js';
import type { RunFact, RunFactName, RunFactValue } from './run-facts.js';
import { replayAttempt } from './run-replay.js';
import type { ReplayContext, ReplayDeps } from './run-replay.js';
import type { RunOutcome } from './stream.js';

export interface RebuildInput {
  context: Omit<ReplayContext, 'model' | 'visualAllowed' | 'ending'>;
  rules: ResultRules;
  targetFor: (budgetUsd: number | undefined) => FoldTarget;
  agentRunOf: (attempt: number) => string | undefined;
  resultLeftOnDisk: () => ResultSnapshot | undefined;
}

export interface Leftovers {
  result: CoordinatorResult | undefined;
  resultFailure: ResultFailure | undefined;
  liveBase: RunFact<'liveBase'>;
  proposalTaken: RunFact<'proposalTaken'>;
  choiceTaken: RunFact<'choiceTaken'>;
  picturesTaken: RunFact<'picturesTaken'>;
}

export interface NextAttemptNeeds {
  deadlineAt: Date;
  messages: string[];
  restartNote: string | undefined;
  approvedFingerprint: RunFact<'approvedFingerprint'>;
  selfStart: RunFact<'selfStart'>;
  depsReady: RunFact<'depsReady'>;
  assumptionNote: RunFact<'assumptionNote'>;
  liveBase: RunFact<'liveBase'>;
}

type Reached =
  | ({ kind: 'coordinator_decided'; decision: Decision; attempts: AttemptVerdict['kind'][] } & Leftovers)
  | ({ kind: 'pending'; pass: number; passAttempt: number; lastError: string; modelRetryNote: string | undefined; attempts: AttemptVerdict['kind'][] } & NextAttemptNeeds);

export type Rebuilt = (Reached | { kind: 'unresolved'; why: string }) & { savedStop: unknown };

interface Progress {
  pass: number;
  passAttempt: number;
  lastError: string;
  restartPending: boolean;
  decision: Decision | undefined;
  result: CoordinatorResult | undefined;
  resultFailure: ResultFailure | undefined;
  modelRetryNote: string | undefined;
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
  const context = { ...rebuild.input.context, model: saved.model, visualAllowed: saved.visualAllowed, ending: false };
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
    const modelRetryNote = pass.decision.kind === 'blocked' ? pass.decision.reason : undefined;
    Object.assign(progress, { pass: 2, passAttempt: 1, lastError: '', resultFailure: undefined, modelRetryNote });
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
  progress.resultFailure = { kind: 'crash' };
  endPass(progress, { decision: attemptsFailedDecision(message), modelFixable: false }, model);
}

function finishPass(rebuild: Rebuild, progress: Progress, snapshot: ResultSnapshot, model: string): void {
  progress.result = snapshot.read.result;
  progress.resultFailure = snapshot.read.result !== undefined ? undefined : { kind: snapshot.exists ? 'malformed_result' : 'no_result' };
  endPass(progress, passFromRead(snapshot.read, rebuild.input.rules), model);
}

function advance(rebuild: Rebuild, progress: Progress, verdict: AttemptVerdict, snapshot: ResultSnapshot, model: string): void {
  const offSubscription = rebuild.overflow?.provider;
  if (verdict.kind === 'restart') {
    progress.restartPending = false;
    return;
  }
  if (verdict.kind === 'failed') return countFailure(progress, verdict.message, model);
  if (verdict.kind === 'finished') return finishPass(rebuild, progress, snapshot, model);
  if (verdict.kind === 'visual') return endPass(progress, visualDecision(verdict.path), model);
  if (verdict.kind === 'terminated') progress.decision = verdict.termination;
  if (verdict.kind === 'limit_hit') progress.decision = limitDecision(offSubscription, verdict.resetsAt);
  if (verdict.kind === 'credit_exhausted') progress.decision = creditDecision(verdict.provider);
  if (verdict.kind === 'spend_limit') progress.decision = spendLimitDecision();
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
  advance(rebuild, progress, verdict, snapshot, saved.model);
  stopIfBudgetSpent(rebuild, progress);
}

function leftovers(rebuild: Rebuild, progress: Progress | undefined): Leftovers {
  const { db } = rebuild.deps;
  const { runId } = rebuild.input.context;
  return {
    result: progress?.result,
    resultFailure: progress?.resultFailure,
    liveBase: readRunFact(db, runId, 'liveBase'),
    proposalTaken: readRunFact(db, runId, 'proposalTaken'),
    choiceTaken: readRunFact(db, runId, 'choiceTaken'),
    picturesTaken: readRunFact(db, runId, 'picturesTaken'),
  };
}

function savedDeadline(deadlineAt: string | undefined): Date {
  const deadline = new Date(deadlineAt ?? Number.NaN);
  if (Number.isNaN(deadline.getTime())) throw new Unresolved('the deadline was not saved or cannot be read');
  return deadline;
}

function nextAttemptNeeds(rebuild: Rebuild, state: SavedRunState): NextAttemptNeeds {
  const { db } = rebuild.deps;
  const { runId } = rebuild.input.context;
  const approvedFingerprint = readRunFact(db, runId, 'approvedFingerprint');
  const selfStart = readRunFact(db, runId, 'selfStart');
  if (!approvedFingerprint.known) throw new Unresolved(approvedFingerprint.why);
  if (!selfStart.known) throw new Unresolved(selfStart.why);
  return {
    deadlineAt: savedDeadline(state.deadlineAt),
    messages: state.messages,
    restartNote: state.attempts.at(-1)?.restarted === true ? state.restartReason : undefined,
    approvedFingerprint,
    selfStart,
    depsReady: readRunFact(db, runId, 'depsReady'),
    assumptionNote: readRunFact(db, runId, 'assumptionNote'),
    liveBase: readRunFact(db, runId, 'liveBase'),
  };
}

function terminated(rebuild: Rebuild, attempts: SavedAttempt[], decision: Decision): Reached {
  for (const saved of attempts) replayed(rebuild, saved);
  return { kind: 'coordinator_decided', decision, attempts: [], ...leftovers(rebuild, undefined) };
}

function savedTermination(saved: unknown): Termination {
  const parsed = SAVED_TERMINATION.safeParse(saved);
  if (!parsed.success) throw new Unresolved('the saved termination cannot be read');
  return parsed.data as Termination;
}

function savedDecision(rebuild: Rebuild): Decision | undefined {
  const ended = readRunFact(rebuild.deps.db, rebuild.input.context.runId, 'coordinatorDecision');
  if (!ended.known && ended.saved) throw new Unresolved(ended.why);
  if (!ended.known || ended.value.kind === 'shutdown') return undefined;
  return ended.value as Decision;
}

function asComparable(decision: Decision): unknown {
  return [decision.kind, 'reason' in decision ? decision.reason : undefined];
}

function judged(rebuild: Rebuild, state: SavedRunState, ended: Decision | undefined): Reached {
  const { attempts } = state;
  const progress: Progress = { pass: 1, passAttempt: 1, lastError: '', restartPending: false, decision: undefined, result: undefined, resultFailure: undefined, modelRetryNote: undefined, attempts: [] };
  for (const [index, saved] of attempts.entries()) judge(rebuild, progress, saved, index === attempts.length - 1);
  const { decision, pass, passAttempt, lastError } = progress;
  if (ended !== undefined && (decision === undefined || !isDeepStrictEqual(asComparable(decision), asComparable(ended)))) {
    throw new Unresolved('the saved attempts do not lead to the saved decision');
  }
  if (decision !== undefined) return { kind: 'coordinator_decided', decision, attempts: progress.attempts, ...leftovers(rebuild, progress) };
  const modelRetryNote = passAttempt === 1 ? progress.modelRetryNote : undefined;
  return { kind: 'pending', pass, passAttempt, lastError, modelRetryNote, attempts: progress.attempts, ...nextAttemptNeeds(rebuild, state) };
}

function requireEveryAttempt(rebuild: Rebuild, attempts: SavedAttempt[], restartReason: string | undefined): void {
  const gap = attempts.some((saved, index) => saved.attempt !== index + 1);
  if (gap || rebuild.input.agentRunOf(attempts.length + 1) !== undefined) throw new Unresolved('a saved attempt is missing');
  if (restartReason !== undefined && !attempts.some((saved) => saved.restarted)) throw new Unresolved('the restarted attempt was not saved');
}

function requiredBaselines({ project }: RebuildInput['context']): RunFactName[] {
  if (deliveryModeOf(project) === 'pr') return ['prBefore'];
  return project.kind === 'docs' ? ['docsRefsBefore', 'docsGap'] : [];
}

function requireBaselines(rebuild: Rebuild): void {
  const { context } = rebuild.input;
  for (const name of requiredBaselines(context)) {
    const fact = readRunFact(rebuild.deps.db, context.runId, name);
    if (!fact.known) throw new Unresolved(fact.why);
  }
}

function rebuildFrom(rebuild: Rebuild, runId: string): Reached {
  const state = readRunState(rebuild.deps.db, runId);
  const { attempts, termination, restartReason } = state;
  requireBaselines(rebuild);
  requireEveryAttempt(rebuild, attempts, restartReason);
  const ended = savedDecision(rebuild);
  if (ended !== undefined && (attempts.length === 0 || SAVED_TERMINATION.safeParse(ended).success)) return terminated(rebuild, attempts, ended);
  if (ended === undefined && termination !== undefined) return terminated(rebuild, attempts, savedTermination(termination));
  return judged(rebuild, state, ended);
}

function reach(deps: ReplayDeps, input: RebuildInput, sink: LineSink): Reached {
  const { runId } = input.context;
  const overflow = readRunFact(deps.db, runId, 'overflow');
  if (!overflow.known) throw new Unresolved(overflow.why);
  const target = input.targetFor(overflow.value?.budgetUsd);
  return rebuildFrom({ deps, input, sink, target, overflow: overflow.value }, runId);
}

export function rebuildRun(deps: ReplayDeps, input: RebuildInput, sink: LineSink): Rebuilt {
  const savedStop = readRunState(deps.db, input.context.runId).termination;
  try {
    return { ...reach(deps, input, sink), savedStop };
  } catch (error) {
    if (error instanceof Unresolved) return { kind: 'unresolved', why: error.message, savedStop };
    throw error;
  }
}
