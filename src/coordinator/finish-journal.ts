import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { WorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import { findAgentExitJson, findLastAgentRunOfRun } from '../store/agent-runs.js';
import type { Redactor } from '../store/redact.js';
import { parsedJson, readRunState } from '../store/run-state.js';
import { renewStoredClaim } from './claim-lease.js';
import { applyDecisionToWorkbench, asHeldBy, FINAL_STATUS, outcomeEventFor, ticketHolds } from './finalize.js';
import type { Decision, FinalizeTarget, Termination } from './finalize.js';
import { agentRecordSchema } from './reporter/contract.js';
import { readRunFact, saveRunFact } from './run-facts.js';
import type { RunFactName } from './run-facts.js';

const WRITE_FAILED_STATUS = 'finalize_failed';
const TICKET_CHANGED = 'ticket_changed';
export const UNFINISHED_REASON = 'Bullpen restarted while delivering this run\'s work. It may already have been pushed, so Bullpen did not run it again. Check the default branch and any pull request before moving this back to Ready';
const UNREADABLE_ENDING_REASON = 'Bullpen restarted while ending this run and cannot read why it was ending it, so it did not run it again. Move this back to Ready to run it again';

const RELEASED_ENDING = z.looseObject({ kind: z.enum(['lost_claim', 'timed_out', 'requeued', RELEASE_STOP_OUTCOME]) });
const BLOCKING_ENDING = z.looseObject({ kind: z.enum(['stopped', 'healing_blocked']), reason: z.string() });

export interface SavedFinish {
  decision: Decision;
  continues: boolean;
  written: boolean | undefined;
  owesPushCheck: boolean;
}

export interface ResumeHost {
  wb: WorkbenchClient;
  ticketId: string;
  claimToken: string | undefined;
  redact: (text: string) => string;
  retryDelayMs: number;
  outcome: (event: NonNullable<ReturnType<typeof outcomeEventFor>>) => void;
  wrote: (ok: boolean) => void;
  failed: (message: string) => void;
}

export interface ResumedFinish {
  status: string;
  decision: Decision;
  wroteNow: boolean;
}

export function beginFinishing(db: DatabaseSync, redactor: Redactor, runId: string, decision: Decision, pushesAfterwards: boolean): Decision {
  if (decision.kind === 'shutdown') return decision;
  try {
    saveRunFact(db, redactor, runId, 'finishingBegun', decision);
    return decision;
  } catch (error) {
    if (decision.kind !== 'done' || !pushesAfterwards) return decision;
    return { kind: 'blocked', reason: `Bullpen could not record that delivery began, so it delivered nothing (${errorMessage(error)})` };
  }
}

function savedDecision(db: DatabaseSync, runId: string, name: RunFactName): Decision | undefined {
  const fact = readRunFact(db, runId, name);
  return fact.known ? fact.value as Decision : undefined;
}

function mayHoldCommits(db: DatabaseSync, runId: string): boolean {
  const agentRun = findLastAgentRunOfRun(db, runId);
  if (agentRun?.exited !== true) return false;
  const exit = agentRecordSchema.safeParse(parsedJson(findAgentExitJson(db, agentRun.id)));
  if (!exit.success || exit.data.kind !== 'exit') return true;
  return exit.data.files?.bundle !== undefined || exit.data.files?.unsavedCommits !== undefined;
}

function savedBlockingEnding(db: DatabaseSync, runId: string): SavedFinish | undefined {
  const { termination } = readRunState(db, runId);
  if (termination === undefined || RELEASED_ENDING.safeParse(termination).success || mayHoldCommits(db, runId)) return undefined;
  const ending = BLOCKING_ENDING.safeParse(termination);
  const decision: Decision = ending.success ? ending.data as Termination : { kind: 'blocked', reason: UNREADABLE_ENDING_REASON };
  return { decision, continues: false, written: undefined, owesPushCheck: true };
}

export function savedFinish(db: DatabaseSync, runId: string): SavedFinish | undefined {
  const first = readRunFact(db, runId, 'finishingBegun');
  if (!first.known && !first.saved) return savedBlockingEnding(db, runId);
  const begun: Decision = first.known ? first.value as Decision : { kind: 'blocked', reason: UNFINISHED_REASON };
  const settled = savedDecision(db, runId, 'finalDecision') ?? savedDecision(db, runId, 'checkedDecision');
  const fact = readRunFact(db, runId, 'resultWritten');
  const written = fact.known ? fact.value : undefined;
  const continues = first.known && settled === undefined && written === undefined && (begun.kind === 'done' || begun.kind === 'blocked');
  return { decision: settled ?? begun, continues, written, owesPushCheck: false };
}

function targetOf(host: ResumeHost, claimToken: string | undefined): FinalizeTarget {
  return { wb: host.wb, ticketId: host.ticketId, claimToken, redact: host.redact, retryDelayMs: host.retryDelayMs };
}

function reportWritten(host: ResumeHost, decision: Decision): void {
  const event = outcomeEventFor(decision);
  if (event !== undefined) host.outcome(event);
}

function writtenAs(decision: Decision, wroteNow: boolean): ResumedFinish {
  return { status: decision.kind === 'shutdown' ? WRITE_FAILED_STATUS : FINAL_STATUS[decision.kind], decision, wroteNow };
}

async function claimLost(host: ResumeHost): Promise<boolean> {
  const { claimToken } = host;
  if (claimToken === undefined) return false;
  return (await renewStoredClaim(() => host.wb.heartbeat(host.ticketId, claimToken), host.failed)) === 'lost';
}

async function writeOnce(host: ResumeHost, decision: Decision): Promise<ResumedFinish> {
  const state = await host.wb.getTicketState(host.ticketId);
  const { status } = state.ticket;
  if (ticketHolds(state, decision, host.redact)) {
    const found = asHeldBy(state, decision);
    host.wrote(true);
    reportWritten(host, found);
    return writtenAs(found, true);
  }
  const held = status === 'in_progress';
  const redeliverable = status === 'ready' && (decision.kind === 'done' || decision.kind === 'blocked');
  if (!held && !redeliverable) return { status: TICKET_CHANGED, decision, wroteNow: false };
  if (held && await claimLost(host)) return writtenAs({ kind: 'lost_claim' }, false);
  const safe: Decision = !held && decision.kind === 'done' ? { kind: 'blocked', reason: UNFINISHED_REASON } : decision;
  const applied = await applyDecisionToWorkbench(targetOf(host, held ? host.claimToken : undefined), safe);
  host.wrote(true);
  reportWritten(host, applied);
  return writtenAs(applied, true);
}

export async function resumeFinish(host: ResumeHost, decision: Decision, written: boolean | undefined): Promise<ResumedFinish> {
  const failedWrite = { status: WRITE_FAILED_STATUS, decision, wroteNow: false };
  if (written === false) return failedWrite;
  if (written === true) {
    reportWritten(host, decision);
    return writtenAs(decision, false);
  }
  try {
    return await writeOnce(host, decision);
  } catch (error) {
    host.failed(`finishing after restart failed: ${errorMessage(error)}`);
    return failedWrite;
  }
}
