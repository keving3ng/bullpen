import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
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
  return deliveryModeOf(project) === 'pr' && project.deploy.kind === 'keg';
}

export interface DeployIntent {
  pending: DeployPending;
  granted: boolean;
}

export function deployIntentFor(db: DatabaseSync, project: ProjectConfig, ticket: WorkbenchTicket, isBarred: RedeployBar, now: Date): DeployIntent | undefined {
  const open = openDeployIntent(db, ticket.id);
  if (open === undefined || (!deploysOnMerge(project) && open.pending.merge !== true)) return undefined;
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

export interface PushedChange {
  project: ProjectConfig;
  ticket: WorkbenchTicket;
  commit: string | undefined;
}

export function pushDeployDecision(pushed: PushedChange, isBarred: RedeployBar, history: DeployHistory): Extract<Decision, { kind: 'blocked' }> {
  const pending = deployPendingOf({ code: DEPLOY_PENDING_CODE, ...(pushed.commit === undefined ? {} : { commit: pushed.commit }) });
  if (pending === undefined) return undeployedPush('Bullpen has no full commit id for it. Deploy it by hand');
  const byHand = `Deploy it by hand.\nDetails: commit ${pending.commit}`;
  const done = { pushConfirmed: true as const, mergedCommit: pending.commit };
  if (!mayRedeploy(pushed.project, pushed.ticket, isBarred)) return { ...undeployedPush(`Bullpen may not deploy this ticket on its own. ${byHand}`), ...done };
  if (deployScheduledBefore(history, pushed.ticket.id, pending.commit)) return { ...undeployedPush(`A deploy was already scheduled for this ticket today, so Bullpen will not schedule another. ${byHand}`), ...done };
  return { kind: 'blocked', ...done, deployRetry: { ...pending, merge: true }, reason: `Bullpen pushed the change to main and deploys it once, then checks it live.\nDetails: commit ${pending.commit}` };
}

export function undeployedPush(why: string): Extract<Decision, { kind: 'blocked' }> {
  return { kind: 'blocked', reason: `Bullpen pushed the change to main but it is not deployed. ${why}` };
}

function deployScheduledBefore({ db, now }: DeployHistory, ticketId: string, commit: string): boolean {
  const scheduled = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'blocked' AND ticket = ? AND json_extract(payload, '$.deployRetryCommit') = ? LIMIT 1").get(ticketId, commit) !== undefined;
  return scheduled || redeployedRecently(db, ticketId, commit, now);
}
