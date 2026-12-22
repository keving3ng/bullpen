import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';

/**
 * BULLPEN-216: a Keg deploy that failed with `configuration_change_required` waits on Keg's infra change request, not
 * on the ticket's code. The coordinator reports the failure and the canonical request Keg returned (`deploy_failure`
 * in its result); Bullpen reads that request in Workbench and blocks the ticket on it:
 *   - open: cause `external_system`, the request linked as a dependency (`depends_on`, `resolution.task_id`), the
 *     other tickets already waiting on it named in the reason. Workbench refuses a claim while it is open, so the
 *     deploy is never retried in a loop; the dependency sweep (src/leon/dependency-unblock.ts) moves the ticket back to
 *     Ready once it is done, and the next attempt is told once to rerun only the failed deploy step.
 *   - cancelled: Kevin decides (`user_input`): nothing will make the deploy pass by itself.
 *   - already done: the change did not fix the deploy, so nothing is resumed; Leon reviews (`verification`).
 */
export const CONFIG_CHANGE_CODE = 'configuration_change_required';
export const EXTERNAL_SYSTEM_CAUSE = 'external_system';
/** The resolution action the dependency sweep looks for: only these external_system blockers are cleared by it. */
export const CONFIG_CHANGE_ACTION = "Bullpen reruns the failed deploy once Keg's change request is done";
const REQUEST_ID = /^[A-Z][A-Z0-9]{0,19}-\d{1,9}$/;
/** A Keg job id (hex or a short token) and a commit id, the only shapes that may reach a later coordinator's prompt. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;
const DONE = 'done';
const CANCELLED = 'cancelled';
const MAX_NAMED_WAITERS = 10;

/** The coordinator's report of a failed Keg deploy (result `deploy_failure`). A malformed one is ignored. */
export const DeployFailure = z.object({
  code: z.string().min(1).max(100),
  /** The canonical Keg change request (a Workbench ticket id) Keg returned or named, never an example id. */
  request: z.string().min(1).max(40).optional(),
  job_id: z.string().min(1).max(100).optional(),
  /** Any string here: configChangeWaitOf drops one that is not a commit id, so a malformed commit keeps the report. */
  commit: z.string().min(1).max(100).optional(),
});
export type DeployFailure = z.infer<typeof DeployFailure>;

/** A ticket's deploy waiting on Keg's change request; `waiters` are the other tickets already waiting on it. */
export interface ConfigChangeWait {
  request: string;
  jobId?: string;
  commit?: string;
  waiters: readonly string[];
}

/** The wait a coordinator's failure report asks for, or undefined when it is not a usable configuration-change report. */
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

/**
 * The Workbench PATCH that blocks the ticket on Keg's change request, given the ticket as it reads now and the
 * request's status (undefined when Workbench could not read it: then it is named but not linked, so nothing resumes it).
 */
export function configChangePatch(ticket: WorkbenchTicket, wait: ConfigChangeWait, requestStatus: string | undefined, coordinatorReason: string): Record<string, unknown> {
  const tail = `\n\nCoordinator: ${coordinatorReason}`;
  if (requestStatus === CANCELLED) {
    return { status: 'blocked', blocker: {
      cause: 'user_input',
      reason: `${waitLine(wait)} Keg's change request ${wait.request} was cancelled, so it will not deploy by itself.${tail}`,
      resolution: { owner: 'user', action: `File the configuration change with Keg again or decide what to do, then move the ticket back to Ready`, task_id: wait.request },
    } };
  }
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

/** The `blocked` event payload fields that record the wait (read back by waitersOf and configChangeResumeNote). */
export function configChangeEventFields(wait: ConfigChangeWait): Record<string, unknown> {
  return { cause: EXTERNAL_SYSTEM_CAUSE, configChangeRequest: wait.request, jobId: wait.jobId ?? null, commit: wait.commit ?? null };
}

/** Tickets Bullpen blocked on this change request, oldest first (the downstream impact named on each new waiter). */
export function waitersOf(db: DatabaseSync, request: string): string[] {
  const rows = db.prepare(`SELECT DISTINCT ticket FROM events WHERE kind = 'blocked' AND ticket IS NOT NULL
    AND json_extract(payload, '$.configChangeRequest') = ? ORDER BY id`).all(request) as Array<{ ticket: string }>;
  return rows.map((row) => row.ticket);
}

/** The sweep's record that a configuration-change wait ended and the ticket went back to Ready. */
export function configChangeResumeFields(request: string): Record<string, unknown> {
  return { source: 'config_change', dependency: request, result: 'ready' };
}

export const CONFIG_CHANGE_RESUME_HEADING = "## Resume after Keg's configuration change";

/**
 * The prompt note for the first run after Keg's change request is done: rerun only the failed deploy step, once, when
 * the original commit is still on main. Empty when there is no such resume, or a run after it already had its one try.
 */
export function configChangeResumeNote(db: DatabaseSync, ticketId: string): string {
  const resume = db.prepare(`SELECT id FROM events WHERE kind = 'ticket_decision' AND ticket = ?
    AND json_extract(payload, '$.source') = 'config_change' AND json_extract(payload, '$.result') = 'ready' ORDER BY id DESC LIMIT 1`).get(ticketId) as { id: number } | undefined;
  if (resume === undefined) return '';
  const runs = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'run_start' AND ticket = ? AND id > ?`).get(ticketId, resume.id) as { n: number };
  // The current run's own run_start is the one allowed; any earlier run after the resume already had its try.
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
