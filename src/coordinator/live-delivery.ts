import type { DatabaseSync } from 'node:sqlite';
import { hasGuardedPush } from '../config.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { isShipped, latestLiveRelease } from '../release/store.js';
import type { EventKind } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { errorMessage } from '../errors.js';
import { isSecurityTicket, secondAgentReason } from '../second-agent.js';
import { activeDeployRetry, mayRedeploy, redeployedRecently } from './deploy-retry.js';
import type { RedeployBar } from './deploy-retry.js';
import { finishedProof } from './finalize.js';
import { deployOnlyOfRun, deploysOnMerge } from './merge-deploy.js';
import type { Decision } from './finalize.js';
import { isEnrolled } from './live-check-proofs.js';
import { deploysAfterBeckwithPush } from './reporter/beckwith-projects.js';
import { needsChecker, needsLiveCheck } from './live-check.js';
import type { LiveCheckGate, LiveCheckOutcome } from './live-check.js';
import { coordinatorAgent } from './paths.js';
import { testsFailedInRun } from './run-facts.js';

type DoneDecision = Extract<Decision, { kind: 'done' }>;
type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

export interface LiveRun {
  runId: string;
  ticketId: string;
  project: ProjectConfig;
  ticket: WorkbenchTicket | undefined;
  liveBase: string | undefined;
  kegToken: string;
  wb: Pick<WorkbenchClient, 'getTicket'>;
  record: (kind: EventKind, payload: Record<string, unknown>) => void;
}

export interface LiveDeliveryHost {
  db: DatabaseSync;
  config: AppConfig;
  redactor: Redactor;
  now: () => Date;
  liveCheck: Pick<LiveCheckGate, 'verify'> | undefined;
  workbench: (agent: string) => Pick<WorkbenchClient, 'getTicketState'>;
  minterTokenIfAny: () => Promise<string[]>;
  isHeldInWorkbench: (ticket: WorkbenchTicket) => boolean;
  isBarredFromRedeploy: RedeployBar;
  isSelfDeployProject: (name: string) => boolean;
  isWorkbenchProject: (project: ProjectConfig) => boolean;
  mainHead: (project: ProjectConfig) => Promise<string>;
  changesOnMain: (project: ProjectConfig, base: string | undefined, head: string | undefined) => Promise<ReadonlyArray<{ path: string }>>;
  fullCommitOnMain: (project: ProjectConfig, commit: string) => Promise<string>;
  event: (kind: EventKind, fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
}

function needsWorkbenchRelease(paths: readonly string[]): boolean {
  return needsChecker(paths) || paths.some((path) => path === 'docs/agent-loop.md' || path.startsWith('workbench/'));
}

function reviewOfLiveWork(decision: BlockedDecision, ticket: WorkbenchTicket, commit: string, hasFailedTests: boolean): Decision {
  const review = { kind: 'blocked', cause: 'verification', alreadyLive: true, ...(decision.retro === undefined ? {} : { retro: decision.retro }) } as const;
  if (isSecurityTicket(ticket)) return { ...review, reason: secondAgentReason(commit, hasFailedTests), secondAgent: {} };
  if (hasFailedTests) return { ...review, reason: `${commit} is live, but the last test run of this work failed. Check it before closing the ticket.` };
  return { ...review, secondCheck: true, reason: `${commit} was already live when the run ended. A second agent checks it against the live release before it closes.` };
}

export function withFailedTests(db: DatabaseSync, runId: string, decision: Decision): Decision {
  if (decision.kind !== 'done' && decision.kind !== 'blocked') return decision;
  return testsFailedInRun(db, runId) ? { ...decision, testsFailed: true } : decision;
}

function checkTicketOf(ticketId: string, ticket: WorkbenchTicket | undefined): { id: string; title: string; description: string; acceptance: string } {
  return { id: ticketId, title: ticket?.title ?? '', description: ticket?.description ?? '', acceptance: ticket?.acceptance ?? '' };
}

export class LiveDelivery {
  constructor(private readonly host: LiveDeliveryHost) {}

  applies(project: ProjectConfig): boolean {
    return this.host.config.liveCheck && needsLiveCheck(project) && isEnrolled(this.host.config.liveCheckProjects, project);
  }

  async changedPaths(project: ProjectConfig, base: string | undefined, commit: string | undefined): Promise<string[] | undefined> {
    const head = commit?.trim().toLowerCase();
    if (base === undefined || head === undefined || !/^[0-9a-f]{40}$/.test(head) || project.prototype !== undefined) return undefined;
    try {
      return (await this.host.changesOnMain(project, base, head)).map((change) => change.path);
    } catch {
      return undefined;
    }
  }

  async workbenchHandoff(run: LiveRun, decision: DoneDecision): Promise<Decision> {
    const commit = decision.result.evidence.commit?.trim().toLowerCase();
    const main = await this.host.mainHead(run.project).catch(() => undefined);
    if (!commit || !(await this.commitOnMain(run.project, commit))) {
      return { kind: 'blocked', cause: 'verification', reason: 'Could not verify the Workbench change on main. Check the pushed revision before release.' };
    }
    const own = await this.changedPaths(run.project, run.liveBase, commit);
    const paths = own?.length && main !== commit ? await this.changedPaths(run.project, run.liveBase, main) : own;
    if (paths === undefined) {
      return { kind: 'blocked', cause: 'verification', reason: 'Could not verify the Workbench change on main. Check the pushed revision before release.' };
    }
    if (paths.length && !needsWorkbenchRelease(paths)) return decision;
    const { proposal, user_action: steps, choice, partly_unread: unread } = decision.result;
    const onlyRelease = [proposal, steps, choice, unread].every((left) => left === undefined);
    const newer = !own?.length || main === commit ? undefined : await this.changedPaths(run.project, commit, main);
    const carriesAll = main === commit || (newer !== undefined && newer.length > 0 && !needsWorkbenchRelease(newer));
    const proof = onlyRelease && own?.length && carriesAll ? finishedProof(decision.result.summary) : undefined;
    return {
      kind: 'blocked', cause: 'verification', releaseCommit: commit, ...(proof === undefined ? {} : { releaseProof: proof }),
      reason: `Workbench needs a separate Manta release for ${commit}. Kevin's standing approval of 22 Dec 2026 covers it once its tests and an independent review pass. An operator must verify scope, build and plan this exact revision, then record the release, /readyz and behavior checks, and record the commit as live in Workbench. If this ticket is still blocked after that, close it by hand; if it moved to review, leave it there. Ask Kevin first if it changes logins, secrets, access or approval rules, or deletes data. Keep blocked if a check fails or the plan is denied, expired or changed.`,
    };
  }

  async settleMergedWork(run: LiveRun, decision: Decision): Promise<Decision> {
    if (decision.kind !== 'blocked') return decision;
    if (decision.deployPending !== undefined && await this.mayRerunDeploy(run, decision.deployPending.commit)) {
      const { mergedCommit: _merged, deployPending, ...rest } = decision;
      return { ...rest, deployRetry: deployPending };
    }
    if (decision.mergedCommit === undefined || (hasGuardedPush(run.project) && deploysAfterBeckwithPush(run.project))) return decision;
    try {
      const commit = await this.host.fullCommitOnMain(run.project, decision.mergedCommit);
      const ticket = await run.wb.getTicket(run.ticketId);
      if (this.host.isHeldInWorkbench(ticket) || activeHold(this.host.db, run.ticketId, this.host.now()) !== undefined) return decision;
      if (isShipped(this.host.db, run.ticketId, commit)) return reviewOfLiveWork(decision, ticket, commit, testsFailedInRun(this.host.db, run.runId));
      const live = latestLiveRelease(this.host.db)?.head;
      const unreleased = await this.host.changesOnMain(run.project, live, commit);
      return unreleased.length === 0 ? reviewOfLiveWork(decision, ticket, commit, testsFailedInRun(this.host.db, run.runId)) : { ...decision, mergedCommit: commit, releaseWait: commit };
    } catch (error) {
      run.record('warn', { runId: run.runId, stage: 'release_wait', message: this.host.redactor.redact(errorMessage(error)) });
      return decision;
    }
  }

  private manualAfterConfigChange(run: LiveRun, decision: Decision): Decision {
    if (decision.kind !== 'blocked' || decision.configChange === undefined) return decision;
    const deploy = deployOnlyOfRun(this.host.db, run.runId);
    if (deploy === undefined) return decision;
    return { kind: 'blocked', reason: `The change merged but is not deployed: Keg needs the configuration change ${decision.configChange.request} first, and Bullpen will not rerun it. Deploy ${deploy.commit} by hand once that is done` };
  }

  async settle(run: LiveRun, decision: Decision): Promise<Decision> {
    return withFailedTests(this.host.db, run.runId, await this.settleWork(run, decision));
  }

  private async settleWork(run: LiveRun, decision: Decision): Promise<Decision> {
    if (decision.kind !== 'done') return this.settleMergedWork(run, this.manualAfterConfigChange(run, decision));
    if (this.host.isWorkbenchProject(run.project)) return this.workbenchHandoff(run, decision);
    return this.applies(run.project) ? this.checkRun(run, decision) : this.settleMergedWork(run, decision);
  }

  async checkRun(run: LiveRun, decision: DoneDecision): Promise<Decision> {
    const deployOnly = (deployOnlyOfRun(this.host.db, run.runId) ?? activeDeployRetry(this.host.db, run.ticketId)) !== undefined;
    const changedPaths = deployOnly ? undefined : await this.changedPaths(run.project, run.liveBase, decision.result.evidence.commit);
    const tokens = async (): Promise<string[]> => [run.kegToken, ...(await this.host.minterTokenIfAny())].filter((token) => token !== '');
    return this.apply({ project: run.project.name, ticket: run.ticketId, runId: run.runId }, decision, async (gate) => gate.verify({
      runId: run.runId,
      project: run.project,
      ticket: checkTicketOf(run.ticketId, run.ticket),
      commit: decision.result.evidence.commit,
      changedPaths,
      onMain: changedPaths !== undefined || (await this.commitOnMain(run.project, decision.result.evidence.commit)),
      kegTokens: tokens,
      releaseVerified: this.host.isSelfDeployProject(run.project.name),
      runStartedAtMs: this.runStartedAtMs(run.runId),
      plainLine: this.plainLineFor(run.ticketId, run.runId, run.ticket?.title),
    }));
  }

  async checkLater(projectName: string, ticketId: string, runId: string, decision: DoneDecision, releaseVerified: boolean): Promise<Decision> {
    return withFailedTests(this.host.db, runId, await this.verifyLater(projectName, ticketId, runId, decision, releaseVerified));
  }

  private async verifyLater(projectName: string, ticketId: string, runId: string, decision: DoneDecision, releaseVerified: boolean): Promise<Decision> {
    const project = this.host.config.projects.find((candidate) => candidate.name === projectName);
    if (project === undefined || !this.applies(project)) return decision;
    const context = { project: projectName, ticket: ticketId, runId };
    return this.apply(context, decision, async (gate) => {
      const ticket = (await this.host.workbench(coordinatorAgent(projectName, ticketId)).getTicketState(ticketId)).ticket;
      return gate.verify({
        runId,
        project,
        ticket: checkTicketOf(ticketId, ticket),
        commit: decision.result.evidence.commit,
        changedPaths: undefined,
        onMain: await this.commitOnMain(project, decision.result.evidence.commit),
        kegTokens: async () => this.host.minterTokenIfAny(),
        releaseVerified,
        runStartedAtMs: this.runStartedAtMs(runId),
        plainLine: this.plainLineFor(ticketId, runId, ticket.title),
      });
    });
  }

  private async mayRerunDeploy(run: LiveRun, commit: string): Promise<boolean> {
    if (deploysOnMerge(run.project)) return false;
    try {
      const ticket = await run.wb.getTicket(run.ticketId);
      if (!mayRedeploy(run.project, ticket, this.host.isBarredFromRedeploy) || redeployedRecently(this.host.db, run.ticketId, commit, this.host.now())) return false;
      return await this.commitOnMain(run.project, commit);
    } catch (error) {
      run.record('warn', { runId: run.runId, stage: 'deploy_retry', message: this.host.redactor.redact(errorMessage(error)) });
      return false;
    }
  }

  private async commitOnMain(project: ProjectConfig, commit: string | undefined): Promise<boolean> {
    const sha = commit?.trim().toLowerCase();
    if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha) || project.prototype !== undefined) return false;
    try {
      await this.host.changesOnMain(project, sha, await this.host.mainHead(project));
      return true;
    } catch {
      return false;
    }
  }

  private async apply(
    context: { project: string; ticket: string; runId: string },
    decision: DoneDecision,
    verify: (gate: Pick<LiveCheckGate, 'verify'>) => Promise<LiveCheckOutcome>,
  ): Promise<Decision> {
    const gate = this.host.liveCheck;
    let outcome: LiveCheckOutcome;
    try {
      outcome = gate === undefined
        ? { kind: 'blocked', reason: 'Independent live check: no checker is configured, so the live result was not checked', cause: 'verification' }
        : await verify(gate);
    } catch (error) {
      outcome = { kind: 'blocked', reason: `Independent live check: the check could not run: ${errorMessage(error)}`, cause: 'verification' };
    }
    const payload = outcome.kind === 'pass' ? { runId: context.runId, stage: 'live_check', result: 'passed', note: outcome.note } : { runId: context.runId, stage: 'live_check', result: 'blocked', reason: outcome.reason };
    this.host.event('health', { project: context.project, ticket: context.ticket, payload });
    if (outcome.kind === 'blocked') return { kind: 'blocked', reason: outcome.reason, cause: outcome.cause };
    return { kind: 'done', result: { ...decision.result, summary: `${decision.result.summary}\n\n${outcome.note}` } };
  }

  private runStartedAtMs(runId: string): number | undefined {
    const row = this.host.db.prepare('SELECT started_at FROM runs WHERE id = ?').get(runId);
    const at = Date.parse(String(row?.['started_at']));
    return Number.isNaN(at) ? undefined : at;
  }

  private plainLineFor(ticketId: string, runId: string, title: string | undefined): string {
    return ticketSummary(this.host.db, ticketId, runId)?.what ?? title ?? 'a change went live';
  }
}
