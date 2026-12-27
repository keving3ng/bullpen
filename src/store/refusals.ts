import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './events.js';
import type { Redactor } from './redact.js';
import { inTransaction } from './transaction.js';

const REPEAT_LOG_MS = 6 * 60 * 60 * 1000;

export interface Refusal {
  actor: string;
  project: string;
  ticket: string;
  autonomous: boolean;
  payload: { reason: string; detail?: string } & Record<string, unknown>;
}

function causeOf({ reason, detail }: Refusal['payload']): string {
  return detail === undefined ? reason : `${reason}:${detail.split(':', 1)[0]}`;
}

export function recordRefusal(db: DatabaseSync, redactor: Redactor, now: Date, refusal: Refusal): void {
  const { actor, project, ticket, payload } = refusal;
  const key = [actor, project, ticket, refusal.autonomous ? 1 : 0];
  const cause = redactor.redact(causeOf(payload));
  inTransaction(db, () => {
    const last = db.prepare('SELECT cause, reason, recorded_at, repeats FROM refusals WHERE actor = ? AND project = ? AND ticket = ? AND autonomous = ?').get(...key);
    if (last?.['cause'] === cause && now.getTime() - Number(last['recorded_at']) < REPEAT_LOG_MS) {
      db.prepare('UPDATE refusals SET repeats = repeats + 1 WHERE actor = ? AND project = ? AND ticket = ? AND autonomous = ?').run(...key);
      return;
    }
    const repeats = Number(last?.['repeats'] ?? 0);
    const unlogged = repeats === 0 ? {} : { repeats, repeatedReason: String(last?.['reason']) };
    appendEvent(db, redactor, { actor, kind: 'refused', project, ticket, payload: { ...payload, ...unlogged } });
    db.prepare(
      'INSERT INTO refusals (actor, project, ticket, autonomous, cause, reason, recorded_at, repeats) VALUES (?, ?, ?, ?, ?, ?, ?, 0) '
        + 'ON CONFLICT (actor, project, ticket, autonomous) DO UPDATE SET cause = excluded.cause, reason = excluded.reason, recorded_at = excluded.recorded_at, repeats = 0',
    ).run(...key, cause, redactor.redact(payload.reason), now.getTime());
  });
}
