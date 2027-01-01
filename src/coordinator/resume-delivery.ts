import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf, hasGuardedPush, prBranchFor, sandboxOf } from '../config.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import { parsePullUrl, pullUrlOf } from '../clients/github-pulls.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { renewStoredClaim, renewWhile } from './claim-lease.js';
import type { ClaimConfirmation } from './claim-lease.js';
import type { Decision } from './finalize.js';
import { UNFINISHED_REASON } from './finish-journal.js';
import { publishEarlierPush, pushGuarded } from './guarded-delivery.js';
import type { GuardedDeliveryHost, GuardedRun } from './guarded-delivery.js';
import type { PushIntent } from './guarded-push.js';
import type { LiveDelivery, LiveRun } from './live-delivery.js';
import { awaitsPullRequest } from './merge-deploy.js';
import { coordinatorAgent, runPaths } from './paths.js';
import type { PrDelivery, PrRun } from './pr-delivery.js';
import { insertPrWatch, listPrWatches, waitsOnPull } from './pr-watch.js';
import { readRunFact, saveRunFact } from './run-facts.js';
import type { RunFactName } from './run-facts.js';
import { heldDoneWork, heldForUnfiledProposal } from './unfiled-proposal.js';
import type { GitRunner } from './worktree.js';

const MAIN_REF = 'refs/heads/main';
const HTTP_CONFLICT = 409;
const HELD_STATUS = 'in_progress';

type DoneDecision = Extract<Decision, { kind: 'done' }>;

export interface ResumedRun {
  runId: string;
  ticketId: string;
  project: ProjectConfig;
  claimToken: string;
  worktree: string | null;
  returnedBundle?: string | undefined;
  hasNothingToPush?: boolean;
}

export type Continuation = { kind: 'decision'; decision: Decision } | { kind: 'watching' };

export interface ResumeDeliveryHost {
  db: DatabaseSync;
  config: AppConfig;
  redactor: Redactor;
  now: () => Date;
  renewClaimMs: number;
  workbench: (agent: string) => WorkbenchClient;
  isSelfDeployProject: (name: string) => boolean;
  listRemoteRefs: (project: ProjectConfig) => Promise<Map<string, string>>;
  changesOnMain: (project: ProjectConfig, base: string, head: string) => Promise<unknown>;
  guardedDelivery: () => GuardedDeliveryHost;
  shipReturned: (run: ResumedRun, decision: Decision) => Promise<Decision>;
  guardedGit: (project: ProjectConfig) => GitRunner;
  heldBranch: (ticketId: string) => string;
  live: Pick<LiveDelivery, 'settle'>;
  pulls: Pick<PrDelivery, 'handOff'>;
  event: (kind: EventKind, fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
}

const unfinished = (): Decision => ({ kind: 'blocked', reason: UNFINISHED_REASON });

function workbenchOf(host: ResumeDeliveryHost, run: ResumedRun): WorkbenchClient {
  return host.workbench(coordinatorAgent(run.project.name, run.ticketId));
}

function recorderOf(host: ResumeDeliveryHost, run: ResumedRun): (kind: EventKind, payload: Record<string, unknown>) => void {
  return (kind, payload) => host.event(kind, { project: run.project.name, ticket: run.ticketId, payload });
}

function save(host: ResumeDeliveryHost, run: ResumedRun, name: RunFactName, value: unknown): void {
  saveRunFact(host.db, host.redactor, run.runId, name, value);
}

async function confirmClaim(host: ResumeDeliveryHost, run: ResumedRun): Promise<ClaimConfirmation> {
  try {
    await workbenchOf(host, run).heartbeat(run.ticketId, run.claimToken);
    return 'held';
  } catch (error) {
    return error instanceof WorkbenchError && error.status === HTTP_CONFLICT ? 'lost' : 'unconfirmed';
  }
}

function renewClaim(host: ResumeDeliveryHost, run: ResumedRun): Promise<'ok' | 'lost'> {
  const failed = (message: string): void => recorderOf(host, run)('error', { runId: run.runId, stage: 'resume_claim', message });
  return renewStoredClaim(() => workbenchOf(host, run).heartbeat(run.ticketId, run.claimToken), failed);
}

async function guardedRunOf(host: ResumeDeliveryHost, run: ResumedRun): Promise<GuardedRun> {
  const paths = runPaths(host.config.dataDir, run.project.name, run.ticketId, run.runId, sandboxOf(run.project));
  return {
    runId: run.runId,
    ticketId: run.ticketId,
    project: run.project,
    ticket: await workbenchOf(host, run).getTicket(run.ticketId),
    recordedTicket: () => workbenchOf(host, run).getTicket(run.ticketId),
    worktreeDir: paths.worktreeDir,
    runDir: paths.runDir,
    repoDir: paths.repoDir,
    heldBranch: host.heldBranch(run.ticketId),
    returnedBundle: run.returnedBundle,
    coordGit: host.guardedGit(run.project),
    record: recorderOf(host, run),
    confirmClaim: () => confirmClaim(host, run),
    beforePush: (push) => save(host, run, 'pushIntent', push),
  };
}

async function isOnRemote(host: ResumeDeliveryHost, run: ResumedRun, refs: Map<string, string>, intent: PushIntent): Promise<boolean> {
  if (deliveryModeOf(run.project) === 'pr' || run.project.sideBranch === true) return refs.get(`refs/heads/${intent.branch ?? prBranchFor(run.ticketId)}`) === intent.commit;
  const head = refs.get(MAIN_REF);
  if (head === undefined) return false;
  try {
    await host.changesOnMain(run.project, intent.commit, head);
    return true;
  } catch {
    return false;
  }
}

async function pushOrFinishPush(host: ResumeDeliveryHost, run: ResumedRun, begun: DoneDecision): Promise<Decision> {
  if (run.worktree === null) return unfinished();
  const intent = readRunFact(host.db, run.runId, 'pushIntent');
  if (!intent.known && intent.saved) return unfinished();
  if (intent.known) {
    const refs = await host.listRemoteRefs(run.project);
    if (await isOnRemote(host, run, refs, intent.value)) return publishEarlierPush(host.guardedDelivery(), await guardedRunOf(host, run), begun, intent.value);
    if (refs.get(MAIN_REF) !== intent.value.base) return unfinished();
  }
  return pushGuarded(host.guardedDelivery(), await guardedRunOf(host, run), begun);
}

async function deliveredDecision(host: ResumeDeliveryHost, run: ResumedRun, begun: Decision): Promise<Decision> {
  const saved = readRunFact(host.db, run.runId, 'deliveredDecision');
  if (saved.known) return saved.value as Decision;
  if (host.isSelfDeployProject(run.project.name)) return unfinished();
  if (begun.kind !== 'done' || !hasGuardedPush(run.project) || run.hasNothingToPush === true) return begun;
  if ((await workbenchOf(host, run).getTicket(run.ticketId)).status !== HELD_STATUS) return unfinished();
  const pushed = await pushOrFinishPush(host, run, begun);
  return run.returnedBundle === undefined ? pushed : host.shipReturned(run, pushed);
}

export async function recoverPush(host: ResumeDeliveryHost, run: ResumedRun, begun: Decision): Promise<Decision> {
  try {
    const delivered = await deliveredDecision(host, run, begun);
    save(host, run, 'deliveredDecision', delivered);
    return delivered;
  } catch (error) {
    recorderOf(host, run)('error', { runId: run.runId, stage: 'resume_push', message: host.redactor.redact(errorMessage(error)) });
    return unfinished();
  }
}

function prRunOf(host: ResumeDeliveryHost, run: ResumedRun): PrRun {
  return { runId: run.runId, ticketId: run.ticketId, project: run.project, claimToken: run.claimToken, wb: workbenchOf(host, run), record: recorderOf(host, run) };
}

function watchExisting(host: ResumeDeliveryHost, run: ResumedRun, state: TicketState, url: string): boolean {
  if (!waitsOnPull({ status: state.ticket.status, blocker: state.blocker }, url)) return false;
  insertPrWatch(host.db, { run_id: run.runId, project: run.project.name, ticket: run.ticketId, pr_url: url, since: host.now().toISOString() });
  return true;
}

async function handOffPull(host: ResumeDeliveryHost, run: ResumedRun, delivered: DoneDecision): Promise<Continuation> {
  if (listPrWatches(host.db).some((watch) => watch.run_id === run.runId)) return { kind: 'watching' };
  const state = await workbenchOf(host, run).getTicketState(run.ticketId);
  const ref = parsePullUrl(delivered.result.evidence.url ?? '', run.project.repo);
  if (ref !== undefined && watchExisting(host, run, state, pullUrlOf(ref))) return { kind: 'watching' };
  if (state.ticket.status !== HELD_STATUS) return { kind: 'decision', decision: unfinished() };
  const handoff = await host.pulls.handOff(prRunOf(host, run), delivered);
  return handoff.kind === 'watching' ? handoff : { kind: 'decision', decision: handoff.decision };
}

async function liveRunOf(host: ResumeDeliveryHost, run: ResumedRun): Promise<LiveRun> {
  const wb = workbenchOf(host, run);
  const liveBase = readRunFact(host.db, run.runId, 'liveBase');
  return {
    runId: run.runId,
    ticketId: run.ticketId,
    project: run.project,
    ticket: await wb.getTicket(run.ticketId),
    liveBase: liveBase.known ? liveBase.value : undefined,
    kegToken: '',
    wb,
    record: recorderOf(host, run),
  };
}

function unfiledProposal(host: ResumeDeliveryHost, run: ResumedRun, delivered: Decision): Decision | undefined {
  if (delivered.kind !== 'done' || delivered.result.proposal === undefined || delivered.result.proposal.overtaken !== undefined) return undefined;
  const seen = host.db.prepare("SELECT 1 FROM events WHERE kind = 'proposal' AND json_extract(payload, '$.runId') = ?").get(run.runId);
  if (seen !== undefined) return undefined;
  const commit = delivered.result.evidence.commit ?? 'unknown';
  const reason = `Bullpen restarted before it filed ${delivered.result.proposal.path} in Workbench. The work (commit ${commit}) was delivered and was not run again; file that document by hand, then close this ticket`;
  return heldDoneWork(host.db, run.runId, delivered, reason);
}

export async function continueDelivery(host: ResumeDeliveryHost, run: ResumedRun, delivered: Decision): Promise<Continuation> {
  try {
    const unfiled = unfiledProposal(host, run, delivered);
    if (unfiled !== undefined) return { kind: 'decision', decision: unfiled };
    if (delivered.kind === 'done' && awaitsPullRequest(host.db, run.project, run.runId)) {
      const next = await handOffPull(host, run, delivered);
      return next.kind === 'watching' ? next : { kind: 'decision', decision: heldForUnfiledProposal(host.db, run.runId, next.decision) };
    }
    const settled = await renewWhile(host.renewClaimMs, () => renewClaim(host, run), async () => host.live.settle(await liveRunOf(host, run), delivered));
    const checked = heldForUnfiledProposal(host.db, run.runId, settled);
    save(host, run, 'checkedDecision', checked);
    return { kind: 'decision', decision: checked };
  } catch (error) {
    recorderOf(host, run)('error', { runId: run.runId, stage: 'resume_delivery', message: host.redactor.redact(errorMessage(error)) });
    return { kind: 'decision', decision: unfinished() };
  }
}
