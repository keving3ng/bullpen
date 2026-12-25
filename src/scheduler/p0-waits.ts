import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const EVENT = 'p0_wait';

export function recordP0Wait(deps: { db: DatabaseSync; redactor: Redactor }, project: string, ticket: string, reason: string): void {
  const cleaned = deps.redactor.redact(reason);
  const known = deps.db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.reason') = ?
      AND id > (SELECT COALESCE(MAX(id), 0) FROM events WHERE kind = 'dispatch' AND ticket = ?) LIMIT 1`)
    .get(EVENT, ticket, cleaned, ticket);
  if (known === undefined) appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: EVENT, project, ticket, payload: { ticket, reason: cleaned } });
}
