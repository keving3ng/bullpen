import type { DatabaseSync } from 'node:sqlite';
import type { Notice } from '../messaging/notifier.js';
import { WorkbenchError } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { readResult } from '../read-result.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const DEPLOY_PAUSED = 'deploy_paused';
const PAUSE_EVENT = 'deploy_pause';
const PAUSE_ACTOR = 'bullpen';
const HTTP_NOT_FOUND = 404;
const CLOSED_STATUSES = new Set(['done', 'cancelled']);

export type DeployPause = { request: string; state: 'open' | 'unread' };

export interface DeployPauseDeps {
  db: DatabaseSync;
  redactor: Redactor;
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

export async function deployPauseOf(deps: DeployPauseDeps, project: string): Promise<DeployPause | undefined> {
  const request = openRequest(deps.db, project);
  if (request === undefined) return undefined;
  const result = await readResult(() => deps.requestStatus(request));
  if (!result.read) {
    const { error } = result;
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: 'warn', project, payload: { stage: 'deploy_pause_read', request, message: errorMessage(error) } });
    return error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND ? undefined : { request, state: 'unread' };
  }
  const status = result.value;
  if (CLOSED_STATUSES.has(status)) {
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: PAUSE_EVENT, project, payload: { request, state: 'cleared', status } });
    return undefined;
  }
  if (!pauseEvent(deps.db, project, request, 'noticed')) {
    appendEvent(deps.db, deps.redactor, { actor: PAUSE_ACTOR, kind: PAUSE_EVENT, project, payload: { request, state: 'noticed' } });
    await deps.notify?.({ kind: 'exception', message: 'deploy.paused', topic: project, about: { cause: DEPLOY_PAUSED, subject: `${project}:${request}` }, text: pauseText(project, request) });
  }
  return { request, state: 'open' };
}
