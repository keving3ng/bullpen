import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf, hasGuardedPush } from '../config.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import { parsePullUrl, pullUrlOf, repoSlugOf, slugText } from '../clients/github-pulls.js';
import type { GitHubPullReader } from '../clients/github-pulls.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchQuestionClient, WorkbenchTicket } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { errorMessage } from '../errors.js';
import { endedWait, needsKevinFirst, offKevinListField } from '../off-kevin-list.js';
import { applyDecisionToWorkbench, FINAL_STATUS, outcomeEventFor, ticketHolds } from './finalize.js';
import type { Decision } from './finalize.js';
import { deliveryReceiptOf, isUntested } from './delivery-receipt.js';
import { deploysOnMerge, mergeDeployDecision } from './merge-deploy.js';
import type { DeployHistory } from './merge-deploy.js';
import type { RedeployBar } from './deploy-retry.js';
import { coordinatorAgent } from './paths.js';
import { evaluatePull, insertPrWatch, prOpenPatch, PR_REVIEW_STATUS, setWriteRefused, waitsOnPull } from './pr-watch.js';
import type { PrBlocked, PrOutcome, PrStep, PrWatchRow } from './pr-watch.js';
import { fixProgress, fixRequestOf, FIX_SOURCE, openFindings } from './gauntlet.js';
import type { FixRequest } from './gauntlet.js';
import type { PullRef, PullView } from '../clients/github-pulls.js';
import type { Presentation } from './presentation.js';
import type { RunFact } from './run-facts.js';
import { withFailedTests } from './live-delivery.js';
import { heldForUnfiledProposal } from './unfiled-proposal.js';

const REVIEW_REFUSED_STATUS = 'review_refused';
const READY_STATUS = 'ready';
const WRITE_REFUSED_STATUS = 'finalize_failed';
const HTTP_FORBIDDEN = 403;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
const PASSING_REFUSALS: readonly number[] = [408, 429];
const FIX_ENDING = 'needs the changes Gauntlet asked for';
const MAX_REFUSAL_CHARS = 300;
const PR_WAIT_LIMIT_MS = 24 * 60 * 60_000;
const EVERY_COMMENT = Number.MAX_SAFE_INTEGER;
const REQUEUED_STATUS = FINAL_STATUS.requeued;

type DoneDecision = Extract<Decision, { kind: 'done' }>;

interface CheckedPull {
  ref: PullRef;
  pull: PullView;
  step: PrStep;
}

function overdueDecision(url: string): PrBlocked {
  return {
    kind: 'blocked',
    reason: `pull request ${url} is still not merged one day after Bullpen began watching it: a required check, Gauntlet's review or the merge itself is outstanding`,
    cause: 'user_input',
    userAction: `1. Open ${url} and see which check or review has not finished.\n2. Rerun it, or merge or close the pull request yourself.\n3. Then move this ticket back to Ready, so Bullpen can finish it.`,
  };
}

function unreadableDecision(url: string): PrBlocked {
  return {
    kind: 'blocked',
    reason: `pull request ${url} could not be checked for one day: GitHub or the ticket's comments could not be read`,
    cause: 'user_input',
    userAction: `1. Open ${url} and see whether it still exists and Bullpen may read it.\n2. Merge or close it yourself, or restore Bullpen's access.\n3. Then move this ticket back to Ready, so Bullpen can finish it.`,
  };
}

function guardedDecision(url: string): PrBlocked {
  return { kind: 'blocked', reason: `pull request ${url} has Gauntlet findings, and this project's guarded runs cannot continue an open branch; see the Gauntlet comment on this ticket` };
}

function lastRoundDecision(url: string): PrBlocked {
  return { kind: 'blocked', reason: `pull request ${url} still has Gauntlet findings after its last review round; see the Gauntlet comment on this ticket` };
}

export interface PrRun {
  runId: string;
  ticketId: string;
  project: ProjectConfig;
  claimToken: string;
  wb: Pick<WorkbenchClient, 'getTicket' | 'updateTicket' | 'comment'>;
  record: (kind: EventKind, payload: Record<string, unknown>) => void;
}

export type PullHandoff = { kind: 'finish'; decision: Decision } | { kind: 'watching' };

export interface PrDeliveryHost {
  db: DatabaseSync;
  now: () => Date;
  config: AppConfig;
  redactor: Redactor;
  reader: GitHubPullReader | undefined;
  githubToken: (project: ProjectConfig) => Promise<string>;
  workbench: (agent: string) => WorkbenchClient;
  questions: WorkbenchQuestionClient | undefined;
  finalizeBackoffMs: number;
  mainHead: (project: ProjectConfig) => Promise<string>;
  checkLive: (row: PrWatchRow, decision: DoneDecision) => Promise<Decision>;
  isBarredFromRedeploy: RedeployBar;
  notifyRefusedReview: Presentation['notifyRefusedReview'];
  endRow: (runId: string, status: string, outcome: string, reason?: string) => void;
  ticketChangedStatus: string;
  event: (kind: EventKind, fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
  onPushDeployDone: ((deploy: { project: ProjectConfig; ticket: string; commit: string | undefined }) => void) | undefined;
}

function isForbidden(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === HTTP_FORBIDDEN;
}

function isRefusal(error: unknown): boolean {
  if (!(error instanceof WorkbenchError) || PASSING_REFUSALS.includes(error.status)) return false;
  return error.status >= HTTP_CLIENT_ERROR_MIN && error.status < HTTP_SERVER_ERROR_MIN;
}

function endingOf(url: string, merged: PrOutcome, next: DoneDecision | PrBlocked): string {
  if (next.kind === 'done') return 'was merged';
  if (next.deployRetry !== undefined) return 'was merged but is not deployed';
  if (merged.kind === 'done') return `was merged, but the ticket is not finished: ${next.reason}`;
  const own = `pull request ${url} `;
  return next.reason.startsWith(own) ? next.reason.slice(own.length) : `was not merged: ${next.reason}`;
}

function refusedWriteDecision(url: string, ending: string, refusal: string): PrBlocked {
  return {
    kind: 'blocked',
    reason: `pull request ${url} ${ending}, but for one day Workbench refused to record that on this ticket: ${refusal}`,
    cause: 'user_input',
    userAction: `1. Open ${url} and see what is left to do.\n2. If nothing is left, mark this ticket done yourself.\n3. If work is left, move this ticket back to Ready, so Bullpen runs it again.`,
  };
}

export class PrDelivery {
  constructor(private readonly host: PrDeliveryHost) {}

  async handOff(run: PrRun, decision: DoneDecision): Promise<PullHandoff> {
    const ref = parsePullUrl(decision.result.evidence.url ?? '', run.project.repo);
    if (ref === undefined) {
      return { kind: 'finish', decision: { kind: 'blocked', reason: `PR mode: the result names no pull request of ${run.project.repo} in evidence.url` } };
    }
    const url = pullUrlOf(ref);
    if (this.host.reader === undefined) {
      return { kind: 'finish', decision: { kind: 'blocked', reason: `PR mode: Bullpen has no GitHub reader to watch pull request ${url}` } };
    }
    let step: PrStep | undefined;
    try {
      step = (await this.checkPull(run.project, run.ticketId, url)).step;
    } catch (error) {
      run.record('error', { runId: run.runId, stage: 'pr_check', message: errorMessage(error) });
    }
    if (step?.kind === 'merged') return { kind: 'finish', decision: withFailedTests(this.host.db, run.runId, await this.mergedAtHandOff(run, url, step.decision)) };
    if (step?.kind === 'failed') return { kind: 'finish', decision: step.decision };
    const failure = await this.blockOnOpenPull(run, url, decision.result.summary);
    if (failure !== undefined) {
      return { kind: 'finish', decision: { kind: 'blocked', reason: `PR mode: could not block the ticket on its pull request (${failure}); pull request ${url}` } };
    }
    insertPrWatch(this.host.db, {
      run_id: run.runId, project: run.project.name, ticket: run.ticketId, pr_url: url, since: this.host.now().toISOString(),
    });
    run.record('deploy', { runId: run.runId, stage: 'pr_open', url });
    return { kind: 'watching' };
  }

  private async mergedAtHandOff(run: PrRun, url: string, merged: DoneDecision): Promise<Decision> {
    if (!deploysOnMerge(run.project)) return merged;
    let ticket: WorkbenchTicket;
    try {
      ticket = await run.wb.getTicket(run.ticketId);
    } catch (error) {
      run.record('error', { runId: run.runId, stage: 'pr_check', message: errorMessage(error) });
      return { kind: 'blocked', reason: `The change merged but is not deployed: Bullpen could not read the ticket. Deploy it by hand (pull request ${url})` };
    }
    return mergeDeployDecision({ project: run.project, ticket, url, commit: merged.result.evidence.commit }, this.host.isBarredFromRedeploy, this.deployHistory());
  }

  async checkWatched(row: PrWatchRow): Promise<PrStep> {
    const project = this.host.config.projects.find((candidate) => candidate.name === row.project);
    if (project === undefined || deliveryModeOf(project) !== 'pr') {
      return { kind: 'failed', decision: { kind: 'blocked', reason: `pull request ${row.pr_url}: project ${row.project} is no longer a PR-mode project in projects.json, so Bullpen stopped watching it` } };
    }
    try {
      const checked = await this.checkPull(project, row.ticket, row.pr_url);
      return checked.step.kind === 'wait' ? await this.checkOpenPull(project, row, checked) : checked.step;
    } catch (error) {
      if (row.unreachable_since === null || !this.isDayOld(row.unreachable_since)) throw error;
      this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage: 'pr_check', message: errorMessage(error) } });
      return { kind: 'failed', decision: unreadableDecision(row.pr_url), unread: true };
    }
  }

  private isDayOld(since: string): boolean {
    return this.host.now().getTime() - Date.parse(since) >= PR_WAIT_LIMIT_MS;
  }

  private async checkOpenPull(project: ProjectConfig, row: PrWatchRow, checked: CheckedPull): Promise<PrStep> {
    const url = pullUrlOf(checked.ref);
    const reviewed = await this.reviewStep(row, checked);
    if (reviewed?.kind === 'fix' && hasGuardedPush(project)) return { kind: 'failed', decision: guardedDecision(url) };
    if (reviewed !== undefined) return reviewed;
    return this.isDayOld(row.since) ? { kind: 'failed', decision: overdueDecision(url) } : { kind: 'wait' };
  }

  private async reviewStep(row: PrWatchRow, { ref, pull }: CheckedPull): Promise<PrStep | undefined> {
    const comments = await this.host.workbench(coordinatorAgent(row.project, row.ticket)).listComments(row.ticket, EVERY_COMMENT);
    const findings = openFindings(comments, { repo: slugText(ref.slug), number: ref.number, headSha: pull.headSha });
    if (findings === undefined) return undefined;
    const url = pullUrlOf(ref);
    if (findings.isLastRound) return { kind: 'failed', decision: lastRoundDecision(url) };
    if (fixProgress(this.host.db, row.ticket) === 'started') return undefined;
    return { kind: 'fix', decision: { kind: 'fix', request: fixRequestOf(url, pull.headRef, findings) } };
  }

  private async queueFix(row: PrWatchRow, state: TicketState, request: FixRequest): Promise<boolean> {
    const context = { project: row.project, ticket: row.ticket };
    const wb = this.host.workbench(coordinatorAgent(row.project, row.ticket));
    if (fixProgress(this.host.db, row.ticket) === 'none') {
      this.host.event('ticket_decision', { ...context, payload: { ticket: row.ticket, source: FIX_SOURCE, result: 'intent', ...request } });
    }
    try {
      const ended = endedWait(this.host.redactor, state, `Gauntlet asked for changes on pull request ${request.url}, so Bullpen runs the ticket again to make them.`);
      await wb.updateTicket(row.ticket, state.ticket.version, { status: READY_STATUS, blocker: null, ...offKevinListField(ended) });
    } catch (error) {
      if (state.ticket.status === PR_REVIEW_STATUS && isForbidden(error)) {
        await this.endRefusedReviewWatch(row, errorMessage(error));
        return true;
      }
      this.host.event('error', { ...context, payload: { runId: row.run_id, stage: 'pr_check', message: `could not queue the Gauntlet fix run, retrying at the next check: ${errorMessage(error)}` } });
      return this.endAfterDayOfRefusals(row, wb, error, FIX_ENDING);
    }
    this.host.endRow(row.run_id, REQUEUED_STATUS, 'requeued');
    try {
      await wb.comment(row.ticket, `Bullpen: Gauntlet asked for changes on ${request.url}, so the ticket moved to Ready for one fix run on the same branch.`);
    } catch (error) {
      this.host.event('error', { ...context, payload: { runId: row.run_id, stage: 'pr_comment', message: errorMessage(error) } });
    }
    return true;
  }

  async finishWatch(row: PrWatchRow, merged: PrOutcome): Promise<boolean> {
    const context = { project: row.project, ticket: row.ticket };
    const wb = this.host.workbench(coordinatorAgent(row.project, row.ticket));
    let state: TicketState;
    try {
      state = await wb.getTicketState(row.ticket);
    } catch (error) {
      this.host.event('error', { ...context, payload: { runId: row.run_id, stage: 'pr_check', message: `could not re-read the ticket: ${errorMessage(error)}` } });
      return false;
    }
    const redact = (text: string): string => this.host.redactor.redact(text);
    const givesKevinSteps = merged.kind === 'blocked' && merged.userAction !== undefined;
    if (!givesKevinSteps && needsKevinFirst(state) && waitsOnPull({ status: state.ticket.status, blocker: state.blocker }, row.pr_url)) return false;
    if (merged.kind === 'fix' && waitsOnPull({ status: state.ticket.status, blocker: state.blocker }, row.pr_url)) {
      return this.queueFix(row, state, merged.request);
    }
    if (merged.kind === 'fix' && state.ticket.status === READY_STATUS && fixProgress(this.host.db, row.ticket) === 'requested') {
      this.host.endRow(row.run_id, REQUEUED_STATUS, 'requeued');
      return true;
    }
    if (merged.kind === 'fix') {
      this.endChangedTicketWatch(row, state);
      return true;
    }
    const delivered = merged.kind === 'done' ? await this.afterMergeDecision(row, merged, state) : merged;
    const next = heldForUnfiledProposal(this.host.db, row.run_id, delivered);
    const resumed = next.kind === 'blocked' && next.deployRetry !== undefined && ticketHolds(state, next, redact);
    if (!resumed && !waitsOnPull({ status: state.ticket.status, blocker: state.blocker }, row.pr_url)) {
      this.endChangedTicketWatch(row, state);
      return true;
    }
    if (next.kind !== 'done' && next.kind !== 'blocked') return false;
    const ending = merged.kind === 'done' ? 'was merged' : 'was not merged, and an agent looks at why';
    const target = {
      wb,
      offKevinList: endedWait(this.host.redactor, state, `Pull request ${row.pr_url} ${ending}.`),
      ticketId: row.ticket,
      claimToken: undefined,
      redact,
      retryDelayMs: this.host.finalizeBackoffMs,
      questions: this.host.questions,
      retroactiveReason: `pull request ${row.pr_url} was merged; the ticket waited on it, so it holds no claim`,
      withdrawReason: merged.kind === 'done' ? `pull request ${row.pr_url} merged; its deploy is still to run` : `pull request ${row.pr_url} was not merged`,
    };
    let written: Decision = next;
    try {
      if (!resumed) written = await applyDecisionToWorkbench(target, next);
    } catch (error) {
      if (state.ticket.status === PR_REVIEW_STATUS && isForbidden(error)) {
        await this.endRefusedReviewWatch(row, errorMessage(error));
        return true;
      }
      this.host.event('error', { ...context, payload: { runId: row.run_id, stage: 'pr_check', message: `workbench finalize failed, retrying at the next check: ${errorMessage(error)}` } });
      return this.endAfterDayOfRefusals(row, wb, error, endingOf(row.pr_url, merged, next));
    }
    if (merged.kind === 'done') await this.recordMerge(row, wb, delivered);
    const outcome = outcomeEventFor(written);
    if (outcome !== undefined) this.host.event(outcome.kind, { ...context, payload: { runId: row.run_id, ...outcome.payload } });
    const ended = written.kind === 'blocked' ? written.kind : next.kind;
    this.host.endRow(row.run_id, FINAL_STATUS[ended], ended);
    if (delivered.kind === 'done') this.afterMerged(row, delivered);
    return true;
  }

  private async recordMerge(row: PrWatchRow, wb: WorkbenchClient, decision: Decision): Promise<void> {
    const receipt = deliveryReceiptOf(decision);
    const project = this.host.config.projects.find((candidate) => candidate.name === row.project);
    if (receipt === undefined || project === undefined) return;
    const warn = (stage: string, message: string): void => this.host.event('warn', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage, message } });
    if (isUntested(this.host.db, row.run_id, project)) {
      warn('untested_delivery', `did not record a delivery of ${receipt.commitSha}: Bullpen saw no full test run, or the last one it saw did not pass`);
      return;
    }
    try {
      if (wb.recordUnclaimedDelivery === undefined) throw new Error('this Workbench client cannot record a delivery');
      await wb.recordUnclaimedDelivery(row.ticket, receipt);
    } catch (error) {
      warn('workbench_audit', `record_delivery failed: ${errorMessage(error)}`);
    }
  }

  private endChangedTicketWatch(row: PrWatchRow, state: TicketState): void {
    this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage: 'pr_check', message: `ticket no longer waits on ${row.pr_url} (now ${state.ticket.status}) before it was decided; not overwritten` } });
    this.host.endRow(row.run_id, this.host.ticketChangedStatus, this.host.ticketChangedStatus);
  }

  private async afterMergeDecision(row: PrWatchRow, merged: DoneDecision, state: TicketState): Promise<Decision> {
    const project = this.host.config.projects.find((candidate) => candidate.name === row.project);
    if (project === undefined || !deploysOnMerge(project)) return this.host.checkLive(row, merged);
    return mergeDeployDecision({ project, ticket: state.ticket, url: row.pr_url, commit: merged.result.evidence.commit }, this.host.isBarredFromRedeploy, this.deployHistory());
  }

  private deployHistory(): DeployHistory {
    return { db: this.host.db, now: this.host.now() };
  }

  async checkMainUntouched(run: Pick<PrRun, 'runId' | 'project' | 'record'>, baseline: RunFact<'prBefore'>, decision: Decision): Promise<Decision> {
    if (decision.kind === 'lost_claim' || decision.kind === 'shutdown') return decision;
    const blocked = (why: string): Decision => {
      run.record('warn', { runId: run.runId, stage: 'pr_main_pushed', message: why });
      return { kind: 'blocked', reason: `PR mode: ${why}; Kevin must check main` };
    };
    if (!baseline.known) return blocked(`${baseline.why}, so a push to main during the run cannot be ruled out`);
    const before = baseline.value;
    let after: string;
    try {
      after = await this.host.mainHead(run.project);
    } catch (error) {
      return blocked(`could not list main after the run (${errorMessage(error)}), so a push to main cannot be ruled out`);
    }
    if (after === before) return decision;
    const reader = this.host.reader;
    const slug = repoSlugOf(run.project.repo);
    if (reader === undefined || slug === undefined) return blocked(`main moved during the run (${before}..${after}) and Bullpen cannot read GitHub to check how`);
    let direct: string[];
    try {
      direct = await reader.directMainCommits(slug, before, after, await this.host.githubToken(run.project));
    } catch (error) {
      return blocked(`main moved during the run (${before}..${after}) and Bullpen could not check that each commit came from a merged pull request (${errorMessage(error)})`);
    }
    if (direct.length === 0) return decision;
    return blocked(`main moved during the run through ${direct.length} commit(s) not merged from a pull request: ${direct.slice(0, 5).join(', ')}`);
  }

  private async blockOnOpenPull(run: PrRun, url: string, summary: string): Promise<string | undefined> {
    try {
      const version = (await run.wb.getTicket(run.ticketId)).version;
      await run.wb.updateTicket(run.ticketId, version, prOpenPatch(url), run.claimToken);
    } catch (error) {
      return this.host.redactor.redact(errorMessage(error));
    }
    try {
      await run.wb.comment(run.ticketId, this.host.redactor.redact(`Pull request: ${url}\nBlocked on it until it is merged.\n\n${summary}`));
    } catch (error) {
      run.record('error', { runId: run.runId, stage: 'pr_comment', message: errorMessage(error) });
    }
    return undefined;
  }

  private async checkPull(project: ProjectConfig, ticketId: string, url: string): Promise<CheckedPull> {
    const reader = this.host.reader;
    if (reader === undefined) throw new Error('no GitHub pull request reader is configured');
    const ref = parsePullUrl(url, project.repo);
    if (ref === undefined) throw new Error(`${url} is not a pull request of ${project.repo}`);
    const token = await this.host.githubToken(project);
    const pull = await reader.readPull(ref, token);
    const checks = pull.merged || pull.state === 'closed' ? undefined : await reader.readChecks(ref.slug, pull.headSha, token);
    return { ref, pull, step: evaluatePull(pull, checks, { ticketId, ref }) };
  }

  private async endAfterDayOfRefusals(row: PrWatchRow, wb: WorkbenchClient, error: unknown, ending: string): Promise<boolean> {
    if (!isRefusal(error)) return false;
    if (row.write_refused_since === null) {
      setWriteRefused(this.host.db, row.run_id, this.host.now().toISOString());
      return false;
    }
    if (!this.isDayOld(row.write_refused_since)) return false;
    const refusal = this.host.redactor.redact(errorMessage(error)).slice(0, MAX_REFUSAL_CHARS);
    const decision = refusedWriteDecision(row.pr_url, ending, refusal);
    const parked = await this.parkRefused(row, wb, decision);
    if (parked === 'unavailable') return false;
    const isParked = parked === 'parked';
    const status = isParked ? FINAL_STATUS.blocked : WRITE_REFUSED_STATUS;
    this.host.endRow(row.run_id, status, status, this.host.redactor.redact(decision.reason));
    await this.host.notifyRefusedReview({
      runId: row.run_id,
      ticketId: row.ticket,
      prUrl: row.pr_url,
      message: refusal,
      refusedWrite: { ending: this.host.redactor.redact(ending), isParked },
      onError: (failure) => this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage: 'pr_write_notice', message: failure } }),
    });
    return true;
  }

  private async parkRefused(row: PrWatchRow, wb: WorkbenchClient, decision: PrBlocked): Promise<'parked' | 'refused' | 'unavailable'> {
    const context = { project: row.project, ticket: row.ticket };
    try {
      await applyDecisionToWorkbench({
        wb,
        ticketId: row.ticket,
        claimToken: undefined,
        redact: (text) => this.host.redactor.redact(text),
        retryDelayMs: this.host.finalizeBackoffMs,
        withdrawReason: `Workbench refused for one day to record what happened to pull request ${row.pr_url}`,
      }, decision);
    } catch (error) {
      this.host.event('error', { ...context, payload: { runId: row.run_id, stage: 'pr_check', message: `could not park the ticket after a day of refused writes: ${errorMessage(error)}` } });
      return isRefusal(error) ? 'refused' : 'unavailable';
    }
    const outcome = outcomeEventFor(decision);
    if (outcome !== undefined) this.host.event(outcome.kind, { ...context, payload: { runId: row.run_id, ...outcome.payload } });
    return 'parked';
  }

  private async endRefusedReviewWatch(row: PrWatchRow, message: string): Promise<void> {
    this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage: 'pr_check', message: `Workbench refused to move the ticket out of review; watch ended: ${message}` } });
    this.host.endRow(row.run_id, REVIEW_REFUSED_STATUS, REVIEW_REFUSED_STATUS, message);
    await this.host.notifyRefusedReview({
      runId: row.run_id,
      ticketId: row.ticket,
      prUrl: row.pr_url,
      message,
      onError: (failure) => this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, stage: 'pr_review_notice', message: failure } }),
    });
  }

  private afterMerged(row: PrWatchRow, decision: DoneDecision): void {
    const hook = this.host.onPushDeployDone;
    const project = this.host.config.projects.find((candidate) => candidate.name === row.project);
    if (hook === undefined || project === undefined || project.deploy.kind !== 'push' || project.healthUrl === undefined) return;
    try {
      hook({ project, ticket: row.ticket, commit: decision.result.evidence.commit });
    } catch (error) {
      this.host.event('error', { project: row.project, ticket: row.ticket, payload: { runId: row.run_id, message: `onPushDeployDone failed: ${errorMessage(error)}` } });
    }
  }
}
