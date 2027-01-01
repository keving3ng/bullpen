import type { ProjectConfig } from '../config.js';
import { flattenDirectiveText } from '../directive-notice.js';
import type { Notice } from '../messaging/notifier.js';
import { errorMessage } from '../errors.js';

export type PushHealthResult = 'healthy' | 'unhealthy' | 'unstable' | 'skipped';

export const PUSH_HEALTH_INTERVAL_MS = 60_000;
export const PUSH_HEALTH_TIMEOUT_MS = 15 * 60 * 1000;
export const PUSH_HEALTH_FAILURES = 3;
const PUSH_HEALTH_UNSTABLE_SHARE = 1 / 3;
export const ROLLBACK_PRIORITY = 1;
const SHORT_SHA_LENGTH = 7;
const UNKNOWN_COMMIT = 'unknown';
const MAX_DETAIL_LENGTH = 120;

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
  fileTicket: (input: RollbackTicketInput) => Promise<string>;
  notify: (notice: Notice) => Promise<void>;
  logError: (stage: string, message: string) => void;
  stopped?: () => boolean;
  intervalMs?: number;
  timeoutMs?: number;
}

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

type WatchEnd = { kind: 'healthy' } | { kind: 'stopped' } | { kind: 'unhealthy'; detail: string } | { kind: 'unstable'; detail: string; failed: number; checks: number };

function isStopped(deps: PushHealthDeps): boolean {
  return deps.stopped?.() === true;
}

async function watch(deps: PushHealthDeps, url: string): Promise<WatchEnd> {
  const interval = deps.intervalMs ?? PUSH_HEALTH_INTERVAL_MS;
  const deadline = deps.now() + (deps.timeoutMs ?? PUSH_HEALTH_TIMEOUT_MS);
  let failuresInARow = 0;
  let failed = 0;
  let checks = 0;
  let lastFailure = '';
  do {
    await deps.sleep(interval);
    if (isStopped(deps)) return { kind: 'stopped' };
    const outcome = await safeProbe(deps, url);
    checks += 1;
    if (outcome.healthy) {
      failuresInARow = 0;
    } else {
      failuresInARow += 1;
      failed += 1;
      lastFailure = outcome.detail;
    }
    if (failuresInARow >= PUSH_HEALTH_FAILURES) return { kind: 'unhealthy', detail: lastFailure };
  } while (deps.now() < deadline || failuresInARow > 0);
  return failed / checks >= PUSH_HEALTH_UNSTABLE_SHARE ? { kind: 'unstable', detail: lastFailure, failed, checks } : { kind: 'healthy' };
}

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

async function sendNotice(deps: PushHealthDeps, notice: Notice): Promise<void> {
  try {
    await deps.notify(notice);
  } catch (error) {
    deps.logError('push_health_notice', errorMessage(error));
  }
}

export async function checkPushDeploy(project: ProjectConfig, commit: string | undefined, deps: PushHealthDeps): Promise<PushHealthResult> {
  const url = project.healthUrl;
  if (project.deploy.kind !== 'push' || url === undefined) return 'skipped';
  const watchStartedMs = deps.now();
  const end = await watch(deps, url);
  if (end.kind === 'healthy') return 'healthy';
  if (end.kind === 'stopped') return 'skipped';
  const detail = flattenDirectiveText(end.detail, MAX_DETAIL_LENGTH);
  const ref = `push-health:${project.name}:${shortSha(commit)}`;
  if (end.kind === 'unstable') {
    await sendNotice(deps, {
      kind: 'exception',
      message: 'push_health.unstable',
      ref: `${ref}:unstable`,
      text: `${project.name} is unstable after its latest push deploy: ${url} failed ${end.failed} of ${end.checks} health checks (last failure: ${detail}), and the last check passed. No rollback ticket was filed and nothing was reverted.`,
    });
    return 'unstable';
  }
  const ticketId = await fileRollback(project, commit, url, detail, watchStartedMs, deps);
  const filed = ticketId === undefined ? 'Filing the rollback ticket failed (see the event log).' : `Filed ${ticketId} (P${ROLLBACK_PRIORITY}).`;
  await sendNotice(deps, {
    kind: 'exception',
    message: 'push_health.unhealthy',
    ref,
    text: `${project.name} is unhealthy after its latest push deploy: ${url} (${detail}). ${filed} Nothing was reverted.`,
    ...(ticketId === undefined ? {} : { tickets: [{ id: ticketId }] }),
  });
  return 'unhealthy';
}
