import type { ProjectConfig } from '../config.js';
import { flattenDirectiveText } from '../directive-notice.js';
import type { Notice } from '../messaging/notifier.js';
import { errorMessage } from '../errors.js';

/**
 * Task B5: after a `done` run on a `push` project (CI or Pages ships main), watch the project's health_url
 * for up to 15 minutes. A deploy that keeps failing files one P1 rollback ticket and sends one `exception`
 * notice. It never reverts anything: a human (or a later ticket) decides how to roll back.
 */

export type PushHealthResult = 'healthy' | 'unhealthy' | 'skipped';

/** Probe every 60 s for up to 15 min. */
export const PUSH_HEALTH_INTERVAL_MS = 60_000;
export const PUSH_HEALTH_TIMEOUT_MS = 15 * 60 * 1000;
/** Failed probes in a row that make the deploy unhealthy (one blip while CI swaps the site is tolerated). */
export const PUSH_HEALTH_FAILURES = 3;
/** Workbench priority of the rollback ticket. */
export const ROLLBACK_PRIORITY = 1;
const SHORT_SHA_LENGTH = 7;
const UNKNOWN_COMMIT = 'unknown';
const MAX_DETAIL_LENGTH = 120;

/** One probe's outcome; `detail` names the HTTP status or the network error. */
export interface ProbeOutcome {
  healthy: boolean;
  detail: string;
}

export interface RollbackTicketInput {
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  priority: number;
  idempotencyKey: string;
}

export interface PushHealthDeps {
  probe: (url: string) => Promise<ProbeOutcome>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Files the rollback ticket; resolves to its id. */
  fileTicket: (input: RollbackTicketInput) => Promise<string>;
  notify: (notice: Notice) => Promise<void>;
  /** A failed ticket filing or notice is logged here; the check still ends unhealthy. */
  logError: (stage: string, message: string) => void;
  /** True once Bullpen is shutting down: the watch ends `skipped` without filing or notifying. */
  stopped?: () => boolean;
  intervalMs?: number;
  timeoutMs?: number;
}

/** The first 7 hex of the commit; `unknown` when the coordinator reported none. */
export function shortSha(commit: string | undefined): string {
  const trimmed = (commit ?? '').trim();
  return trimmed === '' ? UNKNOWN_COMMIT : flattenDirectiveText(trimmed.slice(0, SHORT_SHA_LENGTH));
}

export function rollbackTitle(project: string, commit: string | undefined): string {
  return `Rollback needed: ${project} ${shortSha(commit)}`;
}

async function safeProbe(deps: PushHealthDeps, url: string): Promise<ProbeOutcome> {
  try {
    return await deps.probe(url);
  } catch (error) {
    return { healthy: false, detail: errorMessage(error) };
  }
}

type WatchEnd = { kind: 'healthy' } | { kind: 'stopped' } | { kind: 'unhealthy'; detail: string };

function isStopped(deps: PushHealthDeps): boolean {
  return deps.stopped?.() === true;
}

/** Polls until PUSH_HEALTH_FAILURES failures in a row, the deadline, or shutdown. */
async function watch(deps: PushHealthDeps, url: string): Promise<WatchEnd> {
  const interval = deps.intervalMs ?? PUSH_HEALTH_INTERVAL_MS;
  const deadline = deps.now() + (deps.timeoutMs ?? PUSH_HEALTH_TIMEOUT_MS);
  let failures = 0;
  while (deps.now() < deadline) {
    await deps.sleep(interval);
    if (isStopped(deps)) return { kind: 'stopped' };
    const outcome = await safeProbe(deps, url);
    failures = outcome.healthy ? 0 : failures + 1;
    if (failures >= PUSH_HEALTH_FAILURES) return { kind: 'unhealthy', detail: outcome.detail };
  }
  return { kind: 'healthy' };
}

/**
 * One key per project and commit. A commit-less deploy is keyed by when its watch started: each such deploy
 * gets its own ticket, and a retried filing within the same watch reuses the key.
 */
function rollbackKey(project: string, commit: string | undefined, watchStartedMs: number): string {
  return commit === undefined ? `rollback-${project}-${UNKNOWN_COMMIT}-${watchStartedMs}` : `rollback-${project}-${commit}`;
}

async function fileRollback(project: ProjectConfig, commit: string | undefined, url: string, detail: string, watchStartedMs: number, deps: PushHealthDeps): Promise<string | undefined> {
  try {
    return await deps.fileTicket({
      projectId: project.workbenchProject,
      title: rollbackTitle(project.name, commit),
      description: `After the push deploy of ${project.name} at ${commit ?? UNKNOWN_COMMIT}, ${url} failed ${PUSH_HEALTH_FAILURES} health checks in a row (last: ${detail}). Bullpen did not revert anything.`,
      acceptance: `${url} answers 200 again: the bad commit is reverted or fixed on main and redeployed.`,
      priority: ROLLBACK_PRIORITY,
      idempotencyKey: rollbackKey(project.name, commit, watchStartedMs),
    });
  } catch (error) {
    deps.logError('push_health_ticket', errorMessage(error));
    return undefined;
  }
}

/**
 * Watches a push project's deploy of `commit`. `skipped` for a project that is not `push` or has no
 * health_url, or when Bullpen shuts down mid-watch; otherwise `healthy` when the window ends without PUSH_HEALTH_FAILURES failures in a row.
 */
export async function checkPushDeploy(project: ProjectConfig, commit: string | undefined, deps: PushHealthDeps): Promise<PushHealthResult> {
  const url = project.healthUrl;
  if (project.deploy.kind !== 'push' || url === undefined) return 'skipped';
  const watchStartedMs = deps.now();
  const end = await watch(deps, url);
  if (end.kind === 'healthy') return 'healthy';
  if (end.kind === 'stopped') return 'skipped';
  // A confirmed failure is always reported, even if shutdown begins now: nothing would record it after a restart.
  const detail = flattenDirectiveText(end.detail, MAX_DETAIL_LENGTH);
  const ticketId = await fileRollback(project, commit, url, detail, watchStartedMs, deps);
  const filed = ticketId === undefined ? 'Filing the rollback ticket failed (see the event log).' : `Filed ${ticketId} (P${ROLLBACK_PRIORITY}).`;
  try {
    await deps.notify({
      kind: 'exception',
      message: 'push_health.unhealthy',
      ref: `push-health:${project.name}:${shortSha(commit)}`,
      text: `${project.name} is unhealthy after its latest push deploy: ${url} (${detail}). ${filed} Nothing was reverted.`,
      ...(ticketId === undefined ? {} : { tickets: [{ id: ticketId }] }),
    });
  } catch (error) {
    deps.logError('push_health_notice', errorMessage(error));
  }
  return 'unhealthy';
}
