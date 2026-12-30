import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf, isReviewedRelease } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { settledHead, wasRecordedLive } from '../release/reviewed-store.js';
import { activeHold } from '../store/holds.js';
import { DEPLOY_PENDING_CODE, DEPLOY_RETRY_WINDOW_MS, deployPendingOf, mayRedeploy, openDeployIntent, redeployedRecently } from './deploy-retry.js';
import type { DeployPending, RedeployBar } from './deploy-retry.js';
import { readRunFact } from './run-facts.js';
import type { Decision } from './finalize.js';

export interface MergedPull {
  project: ProjectConfig;
  ticket: WorkbenchTicket;
  url: string;
  commit: string | undefined;
}

export function deploysOnMerge(project: ProjectConfig): boolean {
  return deliveryModeOf(project) === 'pr' && project.deploy.kind === 'keg' && !isReviewedRelease(project);
}

export interface DeployIntent {
  pending: DeployPending;
  granted: boolean;
}

export function deployIntentFor(db: DatabaseSync, project: ProjectConfig, ticket: WorkbenchTicket, isBarred: RedeployBar, now: Date): DeployIntent | undefined {
  if (!deploysOnMerge(project)) return undefined;
  const open = openDeployIntent(db, ticket.id);
  if (open === undefined) return undefined;
  const fresh = now.getTime() - open.recordedAtMs <= DEPLOY_RETRY_WINDOW_MS;
  const granted = open.pending.merge === true && fresh && mayRedeploy(project, ticket, isBarred) && activeHold(db, ticket.id, now) === undefined;
  return { pending: open.pending, granted };
}

export function deployOnlyOfRun(db: DatabaseSync, runId: string): DeployPending | undefined {
  const fact = readRunFact(db, runId, 'deployOnly');
  if (!fact.known || fact.value === null) return undefined;
  const { commit, jobId, merge } = fact.value;
  return { commit, ...(jobId === undefined ? {} : { jobId }), ...(merge === undefined ? {} : { merge }) };
}

const REVIEWED_RELEASE_REASON = "The change is on main and ships with Bullpen's next reviewed release.";

export function awaitsReviewedRelease(commit: string | undefined): Extract<Decision, { kind: 'blocked' }> {
  const sha = commit?.trim().toLowerCase();
  if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha)) {
    return { kind: 'blocked', cause: 'verification', reason: 'No full commit on main was named, so Bullpen cannot tell when this change is released.' };
  }
  return { kind: 'blocked', cause: 'dependency', reason: `${REVIEWED_RELEASE_REASON}\nDetails: commit ${sha}`, releaseWait: sha };
}

export function liveBeforeTheRunEnded(commit: string): Extract<Decision, { kind: 'blocked' }> {
  return {
    kind: 'blocked',
    cause: 'verification',
    alreadyLive: true,
    reason: `${commit} was already live when the run ended, so the release job never had a second agent confirm it. Check the ticket is finished before closing it.`,
  };
}

export interface ReviewedHistory {
  db: DatabaseSync;
  changesOnMain: (project: ProjectConfig, base: string | undefined, head: string | undefined) => Promise<ReadonlyArray<{ path: string }>>;
}

export async function wasReleasedByBullpen({ db, changesOnMain }: ReviewedHistory, project: ProjectConfig, commit: string): Promise<boolean> {
  if (wasRecordedLive(db, project.name, commit)) return true;
  const settled = settledHead(db, project.name);
  return settled !== undefined && (await changesOnMain(project, settled, commit)).length === 0;
}

export async function afterReviewedMerge(history: ReviewedHistory, project: ProjectConfig, commit: string | undefined): Promise<Extract<Decision, { kind: 'blocked' }>> {
  const waits = awaitsReviewedRelease(commit);
  if (waits.releaseWait === undefined) return waits;
  return (await wasReleasedByBullpen(history, project, waits.releaseWait)) ? liveBeforeTheRunEnded(waits.releaseWait) : waits;
}

export function claimsReviewedRelease(commit: string | undefined): Extract<Decision, { kind: 'blocked' }> {
  const { releaseWait, ...claimed } = awaitsReviewedRelease(commit);
  return releaseWait === undefined ? claimed : { ...claimed, mergedCommit: releaseWait };
}

export function awaitsPullRequest(db: DatabaseSync, project: ProjectConfig, runId: string): boolean {
  return deliveryModeOf(project) === 'pr' && deployOnlyOfRun(db, runId) === undefined;
}

export interface DeployHistory {
  db: DatabaseSync;
  now: Date;
}

export function mergeDeployDecision(merged: MergedPull, isBarred: RedeployBar, history: DeployHistory): Extract<Decision, { kind: 'blocked' }> {
  const pending = deployPendingOf({ code: DEPLOY_PENDING_CODE, ...(merged.commit === undefined ? {} : { commit: merged.commit }) });
  if (pending === undefined) {
    return { kind: 'blocked', reason: `The change merged but is not deployed: GitHub named no merge commit for pull request ${merged.url}. Deploy it by hand` };
  }
  const mergedCommit = pending.commit;
  if (!mayRedeploy(merged.project, merged.ticket, isBarred)) {
    return { kind: 'blocked', mergedCommit, reason: `The change merged but is not deployed: Bullpen may not deploy this ticket on its own. Deploy ${pending.commit} by hand (pull request ${merged.url})` };
  }
  if (deployScheduledBefore(history, merged.ticket.id, pending.commit)) {
    return { kind: 'blocked', mergedCommit, reason: `The change merged and a deploy was already scheduled for this ticket or commit, so Bullpen will not deploy it again. Check ${pending.commit} is live, else deploy it by hand (pull request ${merged.url})` };
  }
  return { kind: 'blocked', mergedCommit, deployRetry: { ...pending, merge: true }, reason: `The change merged and Bullpen deploys it once, then checks it live. Commit ${pending.commit}, pull request ${merged.url}` };
}

function deployScheduledBefore({ db, now }: DeployHistory, ticketId: string, commit: string): boolean {
  const scheduled = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'blocked' AND ticket = ? AND json_extract(payload, '$.deployRetryCommit') = ? LIMIT 1").get(ticketId, commit) !== undefined;
  return scheduled || redeployedRecently(db, ticketId, commit, now);
}
