import type { DatabaseSync } from 'node:sqlite';
import type { Notice } from '../messaging/notifier.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN-289: while a project's Keg deploy waits on an infra change request (configuration_change_required, see
 * config-change.ts), every new run there would finish its code and meet the same refusal. So the project's deploys
 * pause: automatic starts are refused with `deploy_paused` until the request is done or cancelled, and Kevin gets one
 * notice for the block, not one per ticket. Kevin's own start still goes. The dependency sweep resumes the tickets
 * already waiting, each rerunning only its deploy once.
 *
 * The block is the latest `blocked` event of the project that names a change request; a `deploy_pause` event with
 * state `cleared` ends it, `noticed` records its one notice.
 */
export const DEPLOY_PAUSED = 'deploy_paused';
const PAUSE_EVENT = 'deploy_pause';
const PAUSE_ACTOR = 'bullpen';
const CLOSED_STATUSES = new Set(['done', 'cancelled']);

export interface DeployPauseDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** The change request's Workbench status; throws when it cannot be read. */
  requestStatus: (request: string) => Promise<string>;
  notify?: ((notice: Notice) => Promise<unknown>) | undefined;
}

function openRequest(db: DatabaseSync, project: string): string | undefined {
  const blocked = db.prepare(`SELECT id, json_extract(payload, '$.configChangeRequest') AS request FROM events WHERE kind = 'blocked'
    AND project = ? AND json_extract(payload, '$.configChangeRequest') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(project) as { id: number; request: string } | undefined;
  if (blocked === undefined) return undefined;
  return pauseEvent(db, project, blocked.request, 'cleared', blocked.id) ? undefined : blocked.request;
}

function pauseEvent(db: DatabaseSync, project: string, request: string, state: 'cleared' | 'noticed', afterId = 0): boolean {
  return db.prepare(`SELECT 1 FROM events WHERE kind = '${PAUSE_EVENT}' AND project = ? AND id > ?
    AND json_extract(payload, '$.request') = ? AND json_extract(payload, '$.state') = ? LIMIT 1`).get(project, afterId, request, state) !== undefined;
}

function pauseText(project: string, request: string): string {
  return `Deploys for ${project} are paused. Keg refuses them until its infrastructure config is changed, and it filed change request ${request} for that. `
    + `Bullpen starts no new work in ${project} until that request is done or cancelled, then reruns each waiting deploy once. `
    + 'This is the only notice about it; you can still start a ticket there yourself.';
}

/**
 * The open change request that pauses the project's deploys, or undefined. A request read as done or cancelled ends
 * the pause; one Workbench cannot read does not pause (fail open: a run that deploys anyway only meets Keg's refusal,
 * as before). The first call that finds the pause open sends its one notice.
 */
export async function deployPauseOf(deps: DeployPauseDeps, project: string): Promise<string | undefined> {
  const request = openRequest(deps.db, project);
  if (request === undefined) return undefined;
  let status: string;
  try {
    status = await deps.requestStatus(request);
  } catch (error) {
    // Fail open, but keep the cause: an unreadable request is a warn event, redacted like any event.
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: 'warn', project, payload: { stage: 'deploy_pause_read', request, message: errorMessage(error) } });
    return undefined;
  }
  if (CLOSED_STATUSES.has(status)) {
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: PAUSE_EVENT, project, payload: { request, state: 'cleared', status } });
    return undefined;
  }
  if (!pauseEvent(deps.db, project, request, 'noticed')) {
    // Recorded before the send, so a second caller during the send never sends it again.
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: PAUSE_EVENT, project, payload: { request, state: 'noticed' } });
    await deps.notify?.({ kind: 'exception', message: 'deploy.paused', topic: project, about: { cause: DEPLOY_PAUSED, subject: `${project}:${request}` }, text: pauseText(project, request) });
  }
  return request;
}
