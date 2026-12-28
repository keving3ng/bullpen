import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchEvent, WorkbenchEventPage } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const WORKBENCH_POLL_MS = 30_000;
const MAX_PAGES_PER_POLL = 400;
const CURSOR_ROW_ID = 1;
const POLL_ACTOR = 'workbench-poll';
const PROJECT_STATUS_KIND = 'project_status_changed';
const KINDS_THAT_START_NOTHING: ReadonlySet<string> = new Set([
  'activity', 'checkpoint', 'claim', 'claim_resumed', 'comment', 'dispatch', 'dispatch_failed', 'schema_warning', 'slate',
]);

export interface WorkbenchPollDeps {
  db: DatabaseSync;
  redactor: Redactor;
  readEvents: (after: number) => Promise<WorkbenchEventPage>;
  dispatchSoon: () => Promise<void>;
  stopping: AbortSignal;
}

interface NewEvents {
  cursor: number;
  ticketsChanged: boolean;
}

function canStartSomething(event: WorkbenchEvent): boolean {
  if (event.kind === PROJECT_STATUS_KIND) return true;
  return event.taskId !== undefined && !KINDS_THAT_START_NOTHING.has(event.kind);
}

function savedCursor(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT event_id FROM workbench_cursor WHERE id = ?').get(CURSOR_ROW_ID);
  return row === undefined ? undefined : Number(row['event_id']);
}

function saveCursor(db: DatabaseSync, cursor: number): void {
  db.prepare('INSERT INTO workbench_cursor (id, event_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET event_id = excluded.event_id')
    .run(CURSOR_ROW_ID, cursor);
}

async function readNewEvents(deps: WorkbenchPollDeps, after: number): Promise<NewEvents> {
  let cursor = after;
  let ticketsChanged = false;
  for (let page = 0; page < MAX_PAGES_PER_POLL; page += 1) {
    const { events, nextCursor, more } = await deps.readEvents(cursor);
    ticketsChanged ||= events.some(canStartSomething);
    if (more && nextCursor <= cursor) throw new Error(`workbench event page after ${cursor} did not move on`);
    cursor = nextCursor;
    if (!more) break;
  }
  return { cursor, ticketsChanged };
}

export function createWorkbenchPoll(deps: WorkbenchPollDeps): () => Promise<void> {
  let failing = false;
  return async () => {
    const saved = savedCursor(deps.db);
    let found: NewEvents;
    try {
      found = await readNewEvents(deps, saved ?? 0);
    } catch (error) {
      if (failing || deps.stopping.aborted) return;
      failing = true;
      appendEvent(deps.db, deps.redactor, { actor: POLL_ACTOR, kind: 'warn', payload: { stage: 'workbench_poll', message: errorMessage(error) } });
      return;
    }
    if (deps.stopping.aborted) return;
    failing = false;
    saveCursor(deps.db, found.cursor);
    if (saved !== undefined && found.ticketsChanged) await deps.dispatchSoon();
  };
}
