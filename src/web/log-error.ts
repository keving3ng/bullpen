import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const WEB_ACTOR = 'bullpen';

/** Records a web API or stream failure as an `error` event; if even that fails, says so on stderr (no message text). */
export function logWebError(db: DatabaseSync, redactor: Redactor, stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    appendEvent(db, redactor, { actor: WEB_ACTOR, kind: 'error', payload: { stage, message } });
  } catch {
    console.error(`bullpen: ${stage} failed and the error event could not be written`);
  }
}
