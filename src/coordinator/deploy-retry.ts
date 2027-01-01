import type { DatabaseSync } from 'node:sqlite';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { reportSafely, sleepUnlessAborted } from '../async.js';
import { errorMessage } from '../errors.js';
import { endedWait, needsKevinFirst, offKevinListField } from '../off-kevin-list.js';
import { SELF_DEPLOY_SERVICE } from '../selfdeploy/submit.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { hasHumanHold } from '../trusted-start.js';
import { CONFIG_CHANGE_CODE } from './config-change.js';
import { BECKWITH } from './reporter/launchers.js';
import type { DeployFailure } from './config-change.js';

export const DEPLOY_PENDING_CODE = 'deploy_pending';
export const DEPLOY_RETRY_ACTION = 'Bullpen reruns only the deploy, once';
export const DEPLOY_RETRY_DELAY_MS = 15 * 60_000;
export const DEPLOY_RETRY_WINDOW_MS = 24 * 60 * 60_000;
const DEPLOY_RETRY_SWEEP_MS = 5 * 60_000;
const SOURCE = 'deploy_retry';
const INTENT = 'intent';
const REPORTED = 'reported';
const SKIPPED = 'skipped';
const CONSUMED = 'consumed';
const DROPPED = 'dropped';
const ACTOR = 'bullpen';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
const COMMIT_ID = /^[0-9a-f]{40}$/;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface DeployPending {
  commit: string;
  jobId?: string;
  merge?: true;
}

export const DEPLOY_PENDING_RULE = `   If your commit is pushed to main, nothing but the deploy is left, and the new release never went live because Keg was busy or unreachable, the deploy command could not run, or a build or deploy job ended as failed before releasing, write a "blocked" result with "deploy_failure": {"code": "${DEPLOY_PENDING_CODE}", "commit": "<the full 40-character main commit>", "job_id": "<the failed job, if there is one>"}. Bullpen reruns only the deploy, once, later. Never use this when Keg refused for an approval, permission, policy or configuration reason (denied, expired, still waiting or ${CONFIG_CHANGE_CODE}), when a job is still queued or running, when a release went live and then failed its health check or was rolled back, or when anything else is unfinished.`;

export function deployPendingOf(failure: DeployFailure | undefined): DeployPending | undefined {
  if (failure?.code !== DEPLOY_PENDING_CODE) return undefined;
  const commit = failure.commit?.trim().toLowerCase();
  if (commit === undefined || !COMMIT_ID.test(commit)) return undefined;
  const jobId = failure.job_id;
  return { commit, ...(jobId === undefined || !JOB_ID.test(jobId) ? {} : { jobId }) };
}

export type RedeployBar = (project: ProjectConfig, ticket: WorkbenchTicket) => boolean;

export function mayRedeploy(project: ProjectConfig, ticket: WorkbenchTicket, isBarred: RedeployBar): boolean {
  if (project.deploy.kind !== 'keg' || project.deploy.kegService === SELF_DEPLOY_SERVICE || project.prototype !== undefined) return false;
  return !hasHumanHold(ticket) && !isBarred(project, ticket);
}

export function redeployedRecently(db: DatabaseSync, ticketId: string, commit: string, now: Date): boolean {
  const since = new Date(now.getTime() - DEPLOY_RETRY_WINDOW_MS).toISOString();
  return db.prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = '${SOURCE}' AND json_extract(payload, '$.result') = '${INTENT}'
    AND (ts >= ? OR json_extract(payload, '$.commit') = ?) LIMIT 1`).get(ticketId, since, commit) !== undefined;
}

export function deployScheduledRecently(db: DatabaseSync, ticketId: string, now: Date): boolean {
  const since = new Date(now.getTime() - DEPLOY_RETRY_WINDOW_MS).toISOString();
  return db.prepare(`SELECT 1 AS hit FROM events WHERE ticket = ? AND ts >= ?
    AND ((kind = 'blocked' AND json_extract(payload, '$.deployRetryCommit') IS NOT NULL)
      OR (kind = 'ticket_decision' AND json_extract(payload, '$.source') = '${SOURCE}' AND json_extract(payload, '$.result') = '${INTENT}')) LIMIT 1`).get(ticketId, since) !== undefined;
}

export function hasUndeployedPush(db: DatabaseSync, project: string, ticketId: string): boolean {
  return db.prepare(`SELECT 1 AS hit FROM events p WHERE p.ticket = ? AND p.project = ? AND p.kind = 'deploy'
    AND json_extract(p.payload, '$.stage') = 'guarded_push' AND json_extract(p.payload, '$.target') = 'main'
    AND NOT EXISTS (SELECT 1 FROM events d JOIN runs r ON r.id = json_extract(d.payload, '$.runId')
      WHERE d.ticket = p.ticket AND d.project = p.project AND d.kind = 'done' AND d.id > p.id AND r.launcher_target IS NOT '${BECKWITH}')
    LIMIT 1`).get(ticketId, project) !== undefined;
}

export interface OpenDeployIntent {
  pending: DeployPending;
  recordedAtMs: number;
}

export function openDeployIntent(db: DatabaseSync, ticketId: string): OpenDeployIntent | undefined {
  const intent = db.prepare(`SELECT id, ts, payload FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = '${SOURCE}' AND json_extract(payload, '$.result') = '${INTENT}' ORDER BY id DESC LIMIT 1`).get(ticketId) as { id: number; ts: string; payload: string } | undefined;
  if (intent === undefined) return undefined;
  const closed = db.prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND ticket = ? AND id > ?
    AND json_extract(payload, '$.source') = '${SOURCE}' AND json_extract(payload, '$.result') IN ('${REPORTED}', '${CONSUMED}', '${DROPPED}') LIMIT 1`).get(ticketId, intent.id);
  if (closed !== undefined) return undefined;
  const { commit, jobId, merge } = JSON.parse(intent.payload) as Record<string, unknown>;
  const pending = deployPendingOf({ code: DEPLOY_PENDING_CODE, commit: String(commit), ...(typeof jobId === 'string' ? { job_id: jobId } : {}) });
  return pending === undefined ? undefined : { pending: { ...pending, ...(merge === true ? { merge } : {}) }, recordedAtMs: Date.parse(intent.ts) };
}

export function activeDeployRetry(db: DatabaseSync, ticketId: string): DeployPending | undefined {
  return openDeployIntent(db, ticketId)?.pending;
}

export function closeDeployIntent(deps: Pick<DeployRetryDeps, 'db' | 'redactor'>, run: { project: string; ticket: string }, pending: DeployPending, granted: boolean): void {
  settle(deps, { ...run, ...pending }, granted ? CONSUMED : DROPPED);
}

export function recordDeployReport(db: DatabaseSync, redactor: Redactor, run: { project: string; ticket: string }): void {
  const retry = activeDeployRetry(db, run.ticket);
  if (retry !== undefined) settle({ db, redactor }, { ...run, ...retry }, REPORTED);
}

export function deployRetryResumeNote(retry: DeployPending | undefined): string {
  if (retry === undefined) return '';
  const job = retry.jobId === undefined ? '' : ` (job ${retry.jobId})`;
  const jobCheck = retry.jobId === undefined ? '' : `job ${retry.jobId} and `;
  const offMain = retry.merge === true ? 'report "blocked"' : 'work the ticket normally';
  return `\n## Resume: only the deploy is left
The last attempt finished the code and pushed it; only its deploy did not go out${job}.
If commit ${retry.commit} is still on origin/main (\`git merge-base --is-ancestor ${retry.commit} origin/main\`), do not redo the code. An accepted Keg job can finish after the run that started it, so first check ${jobCheck}Keg's newest release of this service. If a release that contains the commit is already live, do not deploy again: verify and report that release. Otherwise run only the deploy step, once, then verify and report. In evidence.commit put the full commit that Keg released, which must contain ${retry.commit}. If it is not on origin/main, ${offMain}.
`;
}

export interface DeployRetryDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  projects: readonly ProjectConfig[];
  isBarred: RedeployBar;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;
}

interface ScheduledRetry extends DeployPending {
  ticket: string;
  project: string;
  since: string;
}

function dueRetries(db: DatabaseSync, now: Date): ScheduledRetry[] {
  const due = new Date(now.getTime() - DEPLOY_RETRY_DELAY_MS).toISOString();
  const rows = db.prepare(`SELECT ts, ticket, project, payload FROM events e WHERE kind = 'blocked' AND ts <= ?
    AND json_extract(payload, '$.deployRetryCommit') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM events l WHERE l.ticket = e.ticket AND l.id > e.id
      AND (l.kind = 'run_start' OR (l.kind = 'ticket_decision' AND json_extract(l.payload, '$.source') = '${SOURCE}'
        AND json_extract(l.payload, '$.result') IN ('${READY_STATUS}', '${SKIPPED}'))))`).all(due);
  return rows.map((row) => {
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const jobId = payload['deployRetryJob'];
    const merge = payload['deployRetryMerge'] === true ? { merge: true as const } : {};
    return { since: String(row['ts']), ticket: String(row['ticket']), project: String(row['project']), commit: String(payload['deployRetryCommit']), ...(typeof jobId === 'string' ? { jobId } : {}), ...merge };
  });
}

export interface WaitingDeploy {
  ticket: string;
  since: string;
}

export function waitingDeploys(db: DatabaseSync, now: Date): WaitingDeploy[] {
  const waiting = new Map(dueRetries(db, now).map(({ ticket, since }) => [ticket, since]));
  const asked = db.prepare(`SELECT DISTINCT ticket FROM events WHERE kind = 'ticket_decision' AND ticket IS NOT NULL
    AND json_extract(payload, '$.source') = '${SOURCE}' AND json_extract(payload, '$.result') = '${INTENT}'`).all();
  for (const row of asked) {
    const ticket = String(row['ticket']);
    const intent = openDeployIntent(db, ticket);
    if (intent !== undefined && !waiting.has(ticket)) waiting.set(ticket, new Date(intent.recordedAtMs).toISOString());
  }
  return [...waiting].map(([ticket, since]) => ({ ticket, since }));
}

function settle(deps: Pick<DeployRetryDeps, 'db' | 'redactor'>, retry: Omit<ScheduledRetry, 'since'>, result: string): void {
  const { ticket, project, commit, jobId, merge } = retry;
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'ticket_decision', project, ticket, payload: { ticket, source: SOURCE, result, commit, ...(jobId === undefined ? {} : { jobId }), ...(merge === undefined ? {} : { merge }) } });
}

function stillWaiting(deps: DeployRetryDeps, retry: ScheduledRetry, state: TicketState): boolean {
  const project = deps.projects.find((candidate) => candidate.name === retry.project);
  if (project === undefined || !mayRedeploy(project, state.ticket, deps.isBarred)) return false;
  return state.ticket.status === BLOCKED_STATUS && state.blocker?.resolutionAction === DEPLOY_RETRY_ACTION;
}

async function retryOne(deps: DeployRetryDeps, retry: ScheduledRetry): Promise<boolean> {
  if (activeHold(deps.db, retry.ticket, deps.now()) !== undefined) return false;
  const state = await deps.workbench.getTicketState(retry.ticket);
  if (hasWorkbenchHoldLabel(state.ticket.labels)) return false;
  if (!stillWaiting(deps, retry, state) || needsKevinFirst(state)) {
    settle(deps, retry, SKIPPED);
    return false;
  }
  settle(deps, retry, INTENT);
  const ended = endedWait(deps.redactor, state, `Commit ${retry.commit} is on main and only its deploy is left, which Bullpen runs again itself.`);
  await deps.workbench.updateTicket(retry.ticket, state.ticket.version, { status: READY_STATUS, blocker: null, ...offKevinListField(ended) });
  settle(deps, retry, READY_STATUS);
  await deps.workbench.comment(retry.ticket, `Bullpen: commit ${retry.commit} is on main but its deploy did not go out, so the ticket moved to Ready for one deploy-only run.`);
  return true;
}

async function retrySafely(deps: DeployRetryDeps, retry: ScheduledRetry): Promise<boolean> {
  try {
    return await retryOne(deps, retry);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', ticket: retry.ticket, payload: { stage: SOURCE, message: errorMessage(error) } });
    return false;
  }
}

export async function retryPendingDeploys(deps: DeployRetryDeps): Promise<string[]> {
  const moved: string[] = [];
  for (const retry of dueRetries(deps.db, deps.now())) {
    if (await retrySafely(deps, retry)) moved.push(retry.ticket);
  }
  return moved;
}

export async function runDeployRetrySweep(deps: DeployRetryDeps, signal: AbortSignal, onError: (error: unknown) => void, intervalMs = DEPLOY_RETRY_SWEEP_MS): Promise<void> {
  while (!signal.aborted) {
    await sleepUnlessAborted(intervalMs, signal);
    if (signal.aborted) return;
    try {
      await retryPendingDeploys(deps);
    } catch (error) {
      reportSafely(onError, error);
    }
  }
}
