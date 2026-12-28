import type { DatabaseSync } from 'node:sqlite';
import { appendEvent, toStoredEvent } from './events.js';
import type { Redactor } from './redact.js';

export const TOOL_END_EVENT = 'tool_end';

export interface StartedToolCall {
  callId: string;
  name: string;
  runId?: string;
}

export type LostCallOwner = { runId: string } | { actor: string };

const LOST_CALLS = `SELECT * FROM events
  WHERE kind IN ('tool_use', 'subagent_start') AND json_extract(payload, '$.callId') IS NOT NULL
  AND json_extract(payload, '$.callId') NOT IN (SELECT json_extract(payload, '$.callId') FROM events WHERE kind = '${TOOL_END_EVENT}')`;

export function finishedCall(call: StartedToolCall, elapsedMs: number, failed: boolean): Record<string, unknown> {
  return { ...call, finished: true, durationMs: Math.max(0, Math.round(elapsedMs)), failed };
}

export function unfinishedCall(call: StartedToolCall): Record<string, unknown> {
  return { ...call, finished: false, durationMs: null, failed: null };
}

export function endLostToolCalls(db: DatabaseSync, redactor: Redactor, owner: LostCallOwner): void {
  const rows = 'runId' in owner
    ? db.prepare(`${LOST_CALLS} AND json_extract(payload, '$.runId') = ? ORDER BY id`).all(owner.runId)
    : db.prepare(`${LOST_CALLS} AND actor = ? ORDER BY id`).all(owner.actor);
  for (const { actor, project, ticket, directive, payload } of rows.map(toStoredEvent)) {
    const call = { callId: String(payload['callId']), name: String(payload['name']), ...(typeof payload['runId'] === 'string' ? { runId: payload['runId'] } : {}) };
    appendEvent(db, redactor, {
      actor, kind: TOOL_END_EVENT, payload: unfinishedCall(call),
      ...(project === undefined ? {} : { project }), ...(ticket === undefined ? {} : { ticket }), ...(directive === undefined ? {} : { directive }),
    });
  }
}
