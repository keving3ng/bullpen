import { z } from 'zod';
import { isOpusModel } from '../models.js';
import type { OverflowProvider } from '../usage/overflow.js';
import { configChangeWaitOf } from './config-change.js';
import type { ConfigChangeWait } from './config-change.js';
import { decisionFromResult, noResultReason } from './finalize.js';
import type { Decision, Termination } from './finalize.js';
import { CoordinatorResult } from './result.js';
import type { ResultRead } from './result.js';
import type { RunOutcome } from './stream.js';

export const MAX_ATTEMPTS = 2;

export interface ModelPass {
  decision: Decision;
  modelFixable: boolean;
}

export interface AttemptEnd {
  outcome: RunOutcome;
  termination: Termination | undefined;
  visualSwitch: string | undefined;
  earlierResultLeft: boolean;
  resultLineSeen: boolean;
  restarted: boolean;
  offSubscription: OverflowProvider | undefined;
  resultExists: () => boolean;
  resultReadable: () => boolean;
}

export type AttemptVerdict =
  | { kind: 'terminated'; termination: Termination }
  | { kind: 'visual'; path: string }
  | { kind: 'restart' }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'credit_exhausted'; provider: OverflowProvider; message: string }
  | { kind: 'spend_limit'; provider: OverflowProvider; message: string }
  | { kind: 'finished'; keptDespite: string | undefined }
  | { kind: 'failed'; message: string };

function keptDespite(end: AttemptEnd): string | undefined {
  const { outcome } = end;
  if (outcome.kind !== 'error' || !end.resultLineSeen || end.earlierResultLeft) return undefined;
  return end.resultReadable() ? outcome.message : undefined;
}

export function judgeAttempt(end: AttemptEnd): AttemptVerdict {
  const { outcome, offSubscription } = end;
  if (end.termination !== undefined) return { kind: 'terminated', termination: end.termination };
  if (end.visualSwitch !== undefined) return { kind: 'visual', path: end.visualSwitch };
  const kept = keptDespite(end);
  const finished = outcome.kind === 'ok' || kept !== undefined;
  if (end.restarted && !(finished && end.resultExists())) return { kind: 'restart' };
  if (outcome.kind === 'limit_hit') return { kind: 'limit_hit', resetsAt: outcome.resetsAt };
  if (outcome.kind === 'billing_exhausted' && offSubscription !== undefined) return { kind: 'credit_exhausted', provider: offSubscription, message: outcome.message };
  if (outcome.kind === 'spend_limit' && offSubscription !== undefined) return { kind: 'spend_limit', provider: offSubscription, message: outcome.message };
  if (finished) return { kind: 'finished', keptDespite: kept };
  return { kind: 'failed', message: outcome.message };
}

export function visualDecision(path: string): ModelPass {
  return { decision: { kind: 'blocked', reason: `This needs a visual change (${path}), which runs on the frontier model` }, modelFixable: true };
}

export function limitDecision(offSubscription: OverflowProvider | undefined, resetsAt: number | undefined): Decision {
  if (offSubscription === undefined) return { kind: 'limit_hit', resetsAt };
  return { kind: 'requeued', reason: `rate limited on the ${offSubscription === 'anthropic' ? 'API credit' : 'OpenRouter'} key` };
}

export function creditDecision(provider: OverflowProvider): Decision {
  return { kind: 'requeued', reason: `the ${provider === 'anthropic' ? 'API credit' : 'OpenRouter credit'} is used up for this month` };
}

export function spendLimitDecision(): Decision {
  return { kind: 'requeued', reason: "the API credit's monthly spend limit is reached" };
}

export function budgetSpentDecision(budgetUsd: number, lastError: string): Decision {
  return { kind: 'blocked', reason: `overflow run budget of $${budgetUsd} spent: ${lastError}` };
}

export function attemptsFailedDecision(lastError: string): Decision {
  return { kind: 'blocked', reason: `coordinator failed after ${MAX_ATTEMPTS} attempts: ${lastError}` };
}

export interface ResultRules {
  ticketId: string;
  acceptsCause: boolean;
  redeploys: boolean;
  waitersOn: (request: string) => readonly string[];
}

export function passFromRead({ result, problem }: ResultRead, rules: ResultRules): ModelPass {
  const configChange: ConfigChangeWait | undefined = result?.status === 'blocked' ? configChangeWaitOf(result.deploy_failure, rules.ticketId, rules.waitersOn) : undefined;
  const decision: Decision = problem !== undefined ? { kind: 'blocked', reason: noResultReason(problem) } : decisionFromResult(result, rules.acceptsCause, configChange);
  const waitsOnResults = decision.kind === 'blocked' && decision.resultsWait !== undefined;
  const handsOff = decision.kind === 'blocked' && decision.handoff !== undefined;
  return { decision, modelFixable: !waitsOnResults && !handsOff && result?.blocker_cause !== 'user_input' && configChange === undefined && !(rules.redeploys && decision.kind === 'blocked' && decision.deployPending !== undefined) };
}

export function needsModelRetry(pass: ModelPass, model: string | undefined): boolean {
  return pass.modelFixable && pass.decision.kind === 'blocked' && model !== undefined && !isOpusModel(model);
}

const ResultSnapshot = z.object({ exists: z.boolean(), result: CoordinatorResult.optional(), problem: z.string().optional() })
  .refine((snapshot) => (snapshot.result === undefined) !== (snapshot.problem === undefined));

export interface ResultSnapshot {
  exists: boolean;
  read: ResultRead;
}

export function snapshotFields({ exists, read }: ResultSnapshot): object {
  return { exists, ...read };
}

export function savedSnapshot(saved: unknown): ResultSnapshot | undefined {
  const parsed = ResultSnapshot.safeParse(saved);
  if (!parsed.success) return undefined;
  const { exists, result, problem } = parsed.data;
  if (result !== undefined) return { exists, read: { result } };
  return problem === undefined ? undefined : { exists, read: { result: undefined, problem } };
}
