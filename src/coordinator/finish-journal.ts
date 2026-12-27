import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import type { Redactor } from '../store/redact.js';
import { applyDecisionToWorkbench, FINAL_STATUS, outcomeEventFor } from './finalize.js';
import type { Decision, FinalizeTarget } from './finalize.js';
import { readRunFact, saveRunFact } from './run-facts.js';

const WRITE_FAILED_STATUS = 'finalize_failed';
const TICKET_CHANGED = 'ticket_changed';
const UNFINISHED_REASON = 'Bullpen restarted while delivering this run\'s work. It may already have been pushed, so Bullpen did not run it again. Check the default branch and any pull request before moving this back to Ready';

export interface SavedFinish {
  decision: Decision;
  settled: boolean;
  written: boolean | undefined;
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

export function savedFinish(db: DatabaseSync, runId: string): SavedFinish | undefined {
  const begun = readRunFact(db, runId, 'finishingBegun');
  if (!begun.known) return undefined;
  const final = readRunFact(db, runId, 'finalDecision');
  const written = readRunFact(db, runId, 'resultWritten');
  const decision = (final.known ? final.value : begun.value) as Decision;
  return { decision, settled: final.known || decision.kind !== 'done', written: written.known ? written.value : undefined };
}

function targetOf(host: ResumeHost, claimToken: string | undefined): FinalizeTarget {
  return { wb: host.wb, ticketId: host.ticketId, claimToken, redact: host.redact, retryDelayMs: host.retryDelayMs };
}

async function writeOnce(host: ResumeHost, decision: Decision): Promise<ResumedFinish> {
  const { status } = await host.wb.getTicket(host.ticketId);
  const held = status === 'in_progress';
  if (!held && !(status === 'ready' && decision.kind === 'done')) return { status: TICKET_CHANGED, decision };
  const safe: Decision = held ? decision : { kind: 'blocked', reason: UNFINISHED_REASON };
  await applyDecisionToWorkbench(targetOf(host, held ? host.claimToken : undefined), safe);
  const event = outcomeEventFor(safe);
  if (event !== undefined) host.outcome(event);
  host.wrote(true);
  return { status: safe.kind === 'shutdown' ? WRITE_FAILED_STATUS : FINAL_STATUS[safe.kind], decision: safe };
}

export async function resumeFinish(host: ResumeHost, saved: SavedFinish): Promise<ResumedFinish> {
  const decision: Decision = saved.settled ? saved.decision : { kind: 'blocked', reason: UNFINISHED_REASON };
  if (saved.written !== undefined) {
    const written = saved.written && decision.kind !== 'shutdown';
    return { status: written ? FINAL_STATUS[decision.kind] : WRITE_FAILED_STATUS, decision };
  }
  try {
    return await writeOnce(host, decision);
  } catch (error) {
    host.failed(`finishing after restart failed: ${errorMessage(error)}`);
    return { status: WRITE_FAILED_STATUS, decision };
  }
}
