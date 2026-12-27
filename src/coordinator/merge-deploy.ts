import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { activeDeployRetry, DEPLOY_PENDING_CODE, deployPendingOf, mayRedeploy } from './deploy-retry.js';
import type { RedeployBar } from './deploy-retry.js';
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

export function isDeployOnlyRun(db: DatabaseSync, project: ProjectConfig, ticketId: string): boolean {
  return deploysOnMerge(project) && activeDeployRetry(db, ticketId) !== undefined;
}

export function awaitsPullRequest(db: DatabaseSync, project: ProjectConfig, ticketId: string): boolean {
  return deliveryModeOf(project) === 'pr' && !isDeployOnlyRun(db, project, ticketId);
}

export function mergeDeployDecision(merged: MergedPull, isBarred: RedeployBar): Extract<Decision, { kind: 'blocked' }> {
  const pending = deployPendingOf({ code: DEPLOY_PENDING_CODE, ...(merged.commit === undefined ? {} : { commit: merged.commit }) });
  if (pending === undefined) {
    return { kind: 'blocked', reason: `The change merged but is not deployed: GitHub named no merge commit for pull request ${merged.url}. Deploy it by hand` };
  }
  if (!mayRedeploy(merged.project, merged.ticket, isBarred)) {
    return { kind: 'blocked', reason: `The change merged but is not deployed: Bullpen may not deploy this ticket on its own. Deploy ${pending.commit} by hand (pull request ${merged.url})` };
  }
  return { kind: 'blocked', deployRetry: pending, reason: `The change merged and Bullpen deploys it once, then checks it live. Commit ${pending.commit}, pull request ${merged.url}` };
}

export function deployAlreadyScheduled(db: DatabaseSync, ticketId: string, commit: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'blocked' AND ticket = ? AND json_extract(payload, '$.deployRetryCommit') = ? LIMIT 1").get(ticketId, commit) !== undefined;
}
