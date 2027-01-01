import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchQuestionClient } from '../clients/workbench.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { errorMessage } from '../errors.js';
import { readResult } from '../read-result.js';
import { whenOnKevinsList, withdrawnBecause } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import type { AwaitingDecision, AwaitingRow } from './awaiting-deploy.js';
import { renewStoredClaim } from './claim-lease.js';
import { applyDecisionToWorkbench } from './finalize.js';
import type { Decision } from './finalize.js';
import { coordinatorAgent, selfDeployFileFor } from './paths.js';
import { approvalWaitReason, evaluateSelfDeploy, readSelfDeployRecord } from './self-deploy-record.js';
import type { SelfDeployRecord, SelfDeployStep } from './self-deploy-record.js';

const HTTP_NOT_FOUND = 404;
const BLOCKED_STATUS = 'blocked';
const USER_INPUT_CAUSE = 'user_input';
const NO_SELF_DEPLOY_REASON = 'no self-deploy recorded: a bullpen ticket is done only through Keg\'s self-deploy';

type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

export type SelfDeployRunEnd =
  | { kind: 'decision'; decision: Decision }
  | { kind: 'await'; record: SelfDeployRecord; step: SelfDeployStep | undefined };

export interface SelfDeployRun {
  runId: string;
  ticketId: string;
  projectName: string;
  startedAt: string;
  selfDeployFile: string;
  record: (kind: EventKind, payload: Record<string, unknown>) => void;
}

export interface RecordedRunRow {
  id: string;
  project: string;
  ticket: string;
  self_deploy_id: string | null;
  self_deploy_commit: string | null;
}

export interface SelfDeployHandoffHost {
  db: DatabaseSync;
  config: AppConfig;
  redactor: Redactor;
  now: () => Date;
  canReadSelfDeploys: boolean;
  readSelfDeploy: (id: string) => Promise<SelfDeployStatus>;
  isSelfDeployProject: (name: string) => boolean;
  workbench: (agent: string) => WorkbenchClient;
  questions: WorkbenchQuestionClient | undefined;
  finalizeBackoffMs: number;
  event: (kind: EventKind, fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
}

interface DecisionWrite {
  written: Decision;
  failure?: string;
}

export class SelfDeployHandoff {
  constructor(private readonly host: SelfDeployHandoffHost) {}

  async runEnd(run: SelfDeployRun, decision: Decision): Promise<SelfDeployRunEnd> {
    if (!this.host.isSelfDeployProject(run.projectName)) return { kind: 'decision', decision };
    if (decision.kind !== 'done' && decision.kind !== 'blocked') return { kind: 'decision', decision };
    const record = readSelfDeployRecord(run.selfDeployFile, run.ticketId);
    if (record === undefined) {
      return { kind: 'decision', decision: decision.kind === 'done' ? { kind: 'blocked', reason: NO_SELF_DEPLOY_REASON } : decision };
    }
    let view: SelfDeployStatus;
    try {
      view = await this.host.readSelfDeploy(record.selfDeployId);
    } catch (error) {
      run.record('error', { runId: run.runId, stage: 'self_deploy_check', message: errorMessage(error) });
      return { kind: 'await', record, step: undefined };
    }
    const facts = { ticket: run.ticketId, startedAtMs: Date.parse(run.startedAt), commitSha: record.commitSha, sinceMs: this.host.now().getTime(), parkedAtMs: undefined };
    const step = evaluateSelfDeploy(view, facts, this.host.now().getTime());
    if (step.kind !== 'finish') return { kind: 'await', record, step };
    return { kind: 'decision', decision: decision.kind === 'done' ? step.decision : decision };
  }

  captureRecord(run: Pick<SelfDeployRun, 'runId' | 'ticketId' | 'projectName' | 'selfDeployFile'>): void {
    if (!this.host.isSelfDeployProject(run.projectName)) return;
    const record = readSelfDeployRecord(run.selfDeployFile, run.ticketId);
    if (record === undefined) return;
    const diff = record.diff === undefined ? null : JSON.stringify(record.diff);
    this.host.db.prepare('UPDATE runs SET self_deploy_id = ?, self_deploy_commit = ?, self_deploy_diff = ? WHERE id = ?').run(record.selfDeployId, record.commitSha, diff, run.runId);
  }

  recordFor(row: RecordedRunRow): SelfDeployRecord | undefined {
    if (!this.host.canReadSelfDeploys || !this.host.isSelfDeployProject(row.project)) return undefined;
    if (row.self_deploy_id !== null && row.self_deploy_commit !== null) return { selfDeployId: row.self_deploy_id, commitSha: row.self_deploy_commit };
    return readSelfDeployRecord(selfDeployFileFor(this.host.config.dataDir, row.id), row.ticket);
  }

  async renewClaim(row: AwaitingRow): Promise<'ok' | 'lost'> {
    const claimToken = row.claim_token;
    if (claimToken === null) return 'ok';
    return renewStoredClaim(
      () => this.host.workbench(coordinatorAgent(row.project, row.ticket)).heartbeat(row.ticket, claimToken),
      (message) => this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.id, message } }),
    );
  }

  async park(row: AwaitingRow, decision: BlockedDecision): Promise<boolean> {
    const { failure } = await this.writeDecision(row, decision);
    if (failure !== undefined) {
      this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.id, message: `workbench block for approval failed: ${failure}` } });
      return false;
    }
    this.host.event('blocked', { project: row.project, ticket: row.ticket, payload: { runId: row.id, reason: decision.reason, awaitingSelfDeploy: row.self_deploy_id } });
    return true;
  }

  async writeFinish(row: AwaitingRow, decision: AwaitingDecision): Promise<DecisionWrite | 'skipped' | 'unread'> {
    if (decision.kind === 'lost_claim') return { written: decision };
    if (row.self_deploy_parked_at === null) return this.writeDecision(row, decision);
    const parked = await this.readParked(row);
    if (parked === 'unread') return 'unread';
    if (parked === 'gone' || !this.isStillParked(row, parked)) return 'skipped';
    return this.writeDecision(row, decision, this.endedApprovalWait(row, parked, decision));
  }

  async readParked(row: AwaitingRow): Promise<TicketState | 'gone' | 'unread'> {
    const found = await readResult(() => this.host.workbench(coordinatorAgent(row.project, row.ticket)).getTicketState(row.ticket));
    if (found.read) return found.value;
    this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.id, message: `could not re-read the parked ticket: ${errorMessage(found.error)}` } });
    return found.error instanceof WorkbenchError && found.error.status === HTTP_NOT_FOUND ? 'gone' : 'unread';
  }

  private endedApprovalWait(row: AwaitingRow, parked: TicketState, decision: AwaitingDecision): OffKevinList | undefined {
    const ending = decision.kind === 'blocked' ? decision.reason : 'it went live';
    const why = `The wait for approval of self-deploy ${row.self_deploy_id} is over: ${ending}.`;
    return whenOnKevinsList(parked, withdrawnBecause(this.host.redactor, why)).off_kevin_list;
  }

  private async writeDecision(row: AwaitingRow, decision: Decision, offKevinList?: OffKevinList): Promise<DecisionWrite> {
    const target = {
      offKevinList,
      wb: this.host.workbench(coordinatorAgent(row.project, row.ticket)),
      ticketId: row.ticket,
      claimToken: row.claim_token ?? undefined,
      redact: (text: string): string => this.host.redactor.redact(text),
      retryDelayMs: this.host.finalizeBackoffMs,
      questions: this.host.questions,
      retroactiveReason: `Keg self-deploy ${row.self_deploy_id} finished after Kevin's keg-stamper approval; the ticket was blocked for it, so it holds no claim`,
    };
    try {
      return { written: await applyDecisionToWorkbench(target, decision) };
    } catch (error) {
      return { written: decision, failure: errorMessage(error) };
    }
  }

  private isStillParked(row: AwaitingRow, state: TicketState): boolean {
    const blocker = state.blocker;
    const parked = state.ticket.status === BLOCKED_STATUS && blocker?.cause === USER_INPUT_CAUSE && blocker.reason === approvalWaitReason(row.self_deploy_id);
    if (!parked) {
      const payload = { runId: row.id, message: `ticket changed while its self-deploy awaited Kevin's approval (now ${state.ticket.status}); not overwritten` };
      this.host.event('error', { project: row.project, ticket: row.ticket, payload });
    }
    return parked;
  }
}
