import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { KEVIN_ACTION } from '../kevin-hold.js';

export const CONFIG_CHANGE_CODE = 'configuration_change_required';
export const EXTERNAL_SYSTEM_CAUSE = 'external_system';
export const CONFIG_CHANGE_ACTION = "Bullpen reruns the failed deploy once Keg's change request is done";
const REQUEST_ID = /^[A-Z][A-Z0-9]{0,19}-\d{1,9}$/;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;
const DONE = 'done';
export const CANCELLED_REQUEST = 'cancelled';
const MAX_NAMED_WAITERS = 10;

export const DeployFailure = z.object({
  code: z.string().min(1).max(100),
  request: z.string().min(1).max(40).optional(),
  job_id: z.string().min(1).max(100).optional(),
  commit: z.string().min(1).max(100).optional(),
});
export type DeployFailure = z.infer<typeof DeployFailure>;

export interface ConfigChangeWait {
  request: string;
  jobId?: string;
  commit?: string;
  waiters: readonly string[];
}

export function configChangeWaitOf(failure: DeployFailure | undefined, ticketId: string, waitersOn: (request: string) => readonly string[] = () => []): ConfigChangeWait | undefined {
  if (failure?.code !== CONFIG_CHANGE_CODE || failure.request === undefined) return undefined;
  const request = failure.request.trim().toUpperCase();
  if (!REQUEST_ID.test(request) || request === ticketId.toUpperCase()) return undefined;
  return {
    request,
    ...(failure.job_id === undefined || !JOB_ID.test(failure.job_id) ? {} : { jobId: failure.job_id }),
    ...(failure.commit === undefined || !COMMIT_ID.test(failure.commit) ? {} : { commit: failure.commit }),
    waiters: waitersOn(request).filter((id) => id !== ticketId),
  };
}

function waitLine(wait: ConfigChangeWait): string {
  const job = wait.jobId === undefined ? 'the Keg deploy' : `Keg deploy job ${wait.jobId}`;
  return `Keg needs a configuration change before this can deploy: ${job} failed with ${CONFIG_CHANGE_CODE}.`;
}

function waitersLine(wait: ConfigChangeWait): string {
  if (wait.waiters.length === 0) return '';
  const named = wait.waiters.slice(0, MAX_NAMED_WAITERS).join(', ');
  const more = wait.waiters.length > MAX_NAMED_WAITERS ? ` and ${wait.waiters.length - MAX_NAMED_WAITERS} more` : '';
  return ` Also waiting on ${wait.request}: ${named}${more}.`;
}

export function cancelledConfigPatch(wait: ConfigChangeWait, coordinatorReason: string): Record<string, unknown> {
  return { status: 'blocked', blocker: {
    cause: 'user_input',
    reason: `${waitLine(wait)} Keg's change request ${wait.request} was cancelled, so it will not deploy by itself.\n\nCoordinator: ${coordinatorReason}`,
    resolution: { owner: 'agent', action: KEVIN_ACTION },
  } };
}

export function configChangePatch(ticket: WorkbenchTicket, wait: ConfigChangeWait, requestStatus: string | undefined, coordinatorReason: string): Record<string, unknown> {
  const tail = `\n\nCoordinator: ${coordinatorReason}`;
  if (requestStatus === CANCELLED_REQUEST) return cancelledConfigPatch(wait, coordinatorReason);
  if (requestStatus === DONE) {
    return { status: 'blocked', blocker: {
      cause: 'verification',
      reason: `${waitLine(wait)} Keg's change request ${wait.request} is already done, so the change did not fix the deploy; it is not retried.${tail}`,
      resolution: { owner: 'agent', action: 'Leon reviews' },
    } };
  }
  const linked = requestStatus !== undefined;
  const reason = `${waitLine(wait)} Waiting on Keg's change request ${wait.request}${linked ? '' : ' (Workbench could not read it, so it is not linked)'}; the deploy is not retried until it is done.${waitersLine(wait)}${tail}`;
  const blocker = { cause: EXTERNAL_SYSTEM_CAUSE, reason, resolution: { owner: 'agent', action: CONFIG_CHANGE_ACTION, task_id: wait.request } };
  const dependsOn = ticket.dependsOn ?? [];
  if (!linked || dependsOn.includes(wait.request)) return { status: 'blocked', blocker };
  return { status: 'blocked', blocker, depends_on: [...dependsOn, wait.request] };
}

export function configChangeEventFields(wait: ConfigChangeWait): Record<string, unknown> {
  return { cause: EXTERNAL_SYSTEM_CAUSE, configChangeRequest: wait.request, jobId: wait.jobId ?? null, commit: wait.commit ?? null };
}

export function waitersOf(db: DatabaseSync, request: string): string[] {
  const rows = db.prepare(`SELECT DISTINCT ticket FROM events WHERE kind = 'blocked' AND ticket IS NOT NULL
    AND json_extract(payload, '$.configChangeRequest') = ? ORDER BY id`).all(request) as Array<{ ticket: string }>;
  return rows.map((row) => row.ticket);
}

export function configChangeResumeFields(request: string): Record<string, unknown> {
  return { source: 'config_change', dependency: request, result: 'ready' };
}

export const CONFIG_CHANGE_RESUME_HEADING = "## Resume after Keg's configuration change";

export function configChangeResumeNote(db: DatabaseSync, ticketId: string): string {
  const resume = db.prepare(`SELECT id FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = 'config_change' AND json_extract(payload, '$.result') = 'ready' ORDER BY id DESC LIMIT 1`).get(ticketId) as { id: number } | undefined;
  if (resume === undefined) return '';
  const runs = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'run_start' AND ticket = ? AND id > ?`).get(ticketId, resume.id) as { n: number };
  if (runs.n > 1) return '';
  const blocked = db.prepare(`SELECT payload FROM events WHERE kind = 'blocked' AND ticket = ? AND id < ?
    AND json_extract(payload, '$.configChangeRequest') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(ticketId, resume.id) as { payload: string } | undefined;
  if (blocked === undefined) return '';
  const payload = JSON.parse(blocked.payload) as Record<string, unknown>;
  const commit = typeof payload['commit'] === 'string' && COMMIT_ID.test(payload['commit']) ? payload['commit'] : undefined;
  const jobId = typeof payload['jobId'] === 'string' && JOB_ID.test(payload['jobId']) ? payload['jobId'] : undefined;
  const job = jobId === undefined ? '' : ` (job ${jobId})`;
  const request = String(payload['configChangeRequest']);
  const artifact = commit === undefined
    ? 'If the code the last attempt pushed is still on origin/main'
    : `If commit ${commit} is still on origin/main (\`git merge-base --is-ancestor ${commit} origin/main\`)`;
  return `\n${CONFIG_CHANGE_RESUME_HEADING}
Keg's change request ${request} is done. The last attempt finished the code and only its deploy failed${job} with ${CONFIG_CHANGE_CODE}.
${artifact}, do not redo the code: run only the deploy step, once, then verify and report. If it is not, work the ticket normally.
If the deploy fails with ${CONFIG_CHANGE_CODE} again, do not retry it: report it with "deploy_failure" as the lifecycle says.
`;
}
