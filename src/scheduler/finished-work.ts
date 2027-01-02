import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchClient } from '../clients/workbench.js';
import { NO_RESULT_REASON, secondAgentPatchOf } from '../coordinator/finalize.js';
import type { Decision } from '../coordinator/finalize.js';
import { lastTestResult, readRunFact } from '../coordinator/run-facts.js';
import { errorMessage } from '../errors.js';
import { refuseHeldTicket } from '../holds.js';
import { staysStoppedBlocker } from '../kevin-hold.js';
import { readResult } from '../read-result.js';
import { keepHeldOrSecured } from '../release/close.js';
import { REWORK_STAGE } from '../release/rework.js';
import { isSecurityTicket, secondCheckBlocker } from '../second-agent.js';
import { appendEvent } from '../store/events.js';
import { redactDeep } from '../store/redact.js';
import type { Redactor } from '../store/redact.js';
import type { ReadyCandidate } from './auto-dispatch.js';

const ACTOR = 'finished-work';
const PARKED_STAGE = 'finished_parked';
const SETTLED_STAGE = 'second_check_settled';
const LIVE_STAGE = 'release_live';
const SECOND_AGENT_SKIP = 'for a second agent';
const RUN_AGAIN_RESULTS: readonly unknown[] = ['returned', 'closed'];
const CHECK_REASON = 'Its work is already live, so no new run was started. A second agent checks it against the live release, and it runs again only if something is missing.';
const LEON_REASON = 'Its work is already live and the second agent did not close it, so no new run was started. Close it, or move it back to Ready to run it again.';

export interface FinishedWorkDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  now: () => Date;
}

type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;
type Report = { kind: 'unwritten'; decision: Decision; at: string } | { kind: 'waiting' | 'settled' | 'unfinished' };
type LastWord = 'run' | 'leon' | 'none';

function kindOfBlock(decision: BlockedDecision, isWritten: boolean): 'unwritten' | 'waiting' | 'settled' | 'unfinished' {
  if (decision.secondAgent !== undefined) return isWritten ? 'settled' : 'unwritten';
  const isOnMain = [decision.releaseWait, decision.mergedCommit, decision.pushConfirmed, decision.alreadyLive].some((mark) => mark !== undefined);
  return isOnMain ? 'waiting' : 'unfinished';
}

function reportOf(db: DatabaseSync, runId: string, endedAt: string): Report | undefined {
  const fact = readRunFact(db, runId, 'finalDecision');
  if (!fact.known) return undefined;
  const decision = fact.value as Decision;
  if (decision.kind !== 'done' && decision.kind !== 'blocked') return undefined;
  if (decision.kind === 'blocked' && decision.reason.startsWith(NO_RESULT_REASON)) return undefined;
  const written = readRunFact(db, runId, 'resultWritten');
  const isWritten = written.known && written.value;
  const finished = isWritten ? 'settled' : 'unwritten';
  const kind = decision.kind === 'done' ? finished : kindOfBlock(decision, isWritten);
  return kind === 'unwritten' ? { kind, decision, at: endedAt } : { kind };
}

function lastReport(db: DatabaseSync, ticket: string): Report | undefined {
  const runs = db.prepare('SELECT id, ended_at FROM runs WHERE ticket = ? AND ended_at IS NOT NULL ORDER BY started_at DESC, rowid DESC').all(ticket);
  for (const run of runs) {
    const report = reportOf(db, String(run['id']), String(run['ended_at']));
    if (report !== undefined) return report;
  }
  return undefined;
}

function liveReleaseNaming(db: DatabaseSync, ticket: string): { head: string; startedAt: string } | undefined {
  const row = db.prepare(`SELECT head, started_at, EXISTS (SELECT 1 FROM json_each(COALESCE(reverted, '[]')) WHERE value = ?) AS undone FROM self_releases
    WHERE state = 'succeeded' AND EXISTS (SELECT 1 FROM json_each(tickets) WHERE value = ?) ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(ticket, ticket);
  return row === undefined || row['undone'] === 1 ? undefined : { head: String(row['head']), startedAt: String(row['started_at']) };
}

function wordOf(row: Record<string, unknown>): LastWord {
  if (row['stage'] !== SETTLED_STAGE) return 'run';
  if (RUN_AGAIN_RESULTS.includes(row['result'])) return 'run';
  return row['result'] === 'leon' ? 'leon' : 'none';
}

function lastWordSince(db: DatabaseSync, ticket: string, since: string): LastWord {
  const row = db.prepare(`SELECT json_extract(payload, '$.stage') AS stage, json_extract(payload, '$.result') AS result FROM events
    WHERE ts > ? AND ((ticket = ? AND (kind IN ('ticket_reopened', 'ticket_closed')
        OR (kind = 'ticket_decision' AND json_extract(payload, '$.result') = 'ready')
        OR (kind = 'blocked' AND json_extract(payload, '$.stage') = ?)
        OR (kind = 'deploy' AND json_extract(payload, '$.stage') = ?)
        OR (kind = 'deploy' AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.rerun') = 1)))
      OR (kind = 'deploy' AND json_extract(payload, '$.stage') = ? AND (
        EXISTS (SELECT 1 FROM json_each(events.payload, '$.closed') WHERE value = ?)
        OR EXISTS (SELECT 1 FROM json_each(events.payload, '$.skipped') WHERE json_extract(value, '$.ticket') = ? AND json_extract(value, '$.status') = ?))))
    ORDER BY id DESC LIMIT 1`).get(since, ticket, PARKED_STAGE, SETTLED_STAGE, REWORK_STAGE, LIVE_STAGE, ticket, ticket, SECOND_AGENT_SKIP);
  return row === undefined ? 'none' : wordOf(row);
}

function record(deps: FinishedWorkDeps, candidate: ReadyCandidate, payload: Record<string, unknown>): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'blocked', project: candidate.project, ticket: candidate.ticket, payload: { ...payload, waitsOnCode: true } });
}

async function write(deps: FinishedWorkDeps, { ticket }: TicketState, patch: Record<string, unknown>): Promise<void> {
  await deps.workbench.updateTicket(ticket.id, ticket.version, redactDeep(patch, (text) => deps.redactor.redact(text)) as Record<string, unknown>);
}

async function parkUnwritten(deps: FinishedWorkDeps, candidate: ReadyCandidate, state: TicketState, decision: Decision): Promise<void> {
  await write(deps, state, secondAgentPatchOf(decision));
  record(deps, candidate, { stage: PARKED_STAGE, reason: 'finished before, and waits for a second agent' });
}

async function parkLiveSecurity(deps: FinishedWorkDeps, candidate: ReadyCandidate, state: TicketState, liveCommit: string): Promise<boolean> {
  const kept = await keepHeldOrSecured({
    workbench: deps.workbench, isTrusted: async () => true, redact: (text) => deps.redactor.redact(text), now: deps.now, liveCommit,
    isHeld: (id) => refuseHeldTicket(deps.db, id, deps.now()) !== undefined, lastTestResult: (id) => lastTestResult(deps.db, id),
  }, state);
  if (kept !== SECOND_AGENT_SKIP) return false;
  record(deps, candidate, { stage: PARKED_STAGE, reason: 'live, and waits for a second agent' });
  return true;
}

async function parkLiveOrdinary(deps: FinishedWorkDeps, candidate: ReadyCandidate, state: TicketState, word: LastWord): Promise<boolean> {
  if (state.result !== undefined || lastTestResult(deps.db, candidate.ticket) === 'failed') return false;
  if (word === 'leon') {
    await write(deps, state, { status: 'blocked', blocker: staysStoppedBlocker(LEON_REASON, deps.now()) });
    record(deps, candidate, { stage: PARKED_STAGE, reason: LEON_REASON });
    return true;
  }
  await write(deps, state, { status: 'blocked', blocker: secondCheckBlocker(CHECK_REASON, deps.now()) });
  record(deps, candidate, { secondCheck: true, cause: 'release', reason: CHECK_REASON });
  return true;
}

async function parkIfFinished(deps: FinishedWorkDeps, candidate: ReadyCandidate): Promise<boolean> {
  const { db } = deps;
  const { ticket } = candidate;
  if (refuseHeldTicket(db, ticket, deps.now()) !== undefined) return false;
  const report = lastReport(db, ticket);
  if (report?.kind === 'unfinished' || report?.kind === 'settled') return false;
  const live = liveReleaseNaming(db, ticket);
  const unwritten = report?.kind === 'unwritten' && lastWordSince(db, ticket, report.at) !== 'run' ? report.decision : undefined;
  const word = live === undefined ? 'run' : lastWordSince(db, ticket, live.startedAt);
  if (unwritten === undefined && word === 'run') return false;
  const state = await deps.workbench.getTicketState(ticket);
  if (state.ticket.status !== 'ready' || state.ticket.claimActive === true) return true;
  if (state.ticket.kevinHeld === true) return false;
  const isSecurity = isSecurityTicket(state.ticket);
  if (isSecurity && unwritten !== undefined) {
    await parkUnwritten(deps, candidate, state, unwritten);
    return true;
  }
  if (live === undefined || word === 'run') return false;
  return isSecurity ? parkLiveSecurity(deps, candidate, state, live.head) : parkLiveOrdinary(deps, candidate, state, word);
}

function mayStart(candidate: ReadyCandidate): boolean {
  return candidate.held !== true && (candidate.verdict === 'admissible' || candidate.start !== undefined);
}

async function isHeldBack(deps: FinishedWorkDeps, candidate: ReadyCandidate): Promise<boolean> {
  if (!mayStart(candidate)) return false;
  const parked = await readResult(() => parkIfFinished(deps, candidate));
  if (parked.read) return parked.value;
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', project: candidate.project, ticket: candidate.ticket, payload: { stage: 'finished_work', message: errorMessage(parked.error) } });
  return true;
}

export async function withoutFinishedWork(deps: FinishedWorkDeps, candidates: readonly ReadyCandidate[]): Promise<ReadyCandidate[]> {
  const left: ReadyCandidate[] = [];
  for (const candidate of candidates) if (!(await isHeldBack(deps, candidate))) left.push(candidate);
  return left;
}
