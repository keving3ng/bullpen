import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { endedWeeks, type ChatgptWeek } from '../usage/chatgpt-meter.js';

export interface ChatgptWeekRow {
  metric: 'chatgpt_week_used_pct' | 'chatgpt_week_unused_points';
  day: string;
  value: number | null;
  detail: { reset_at: string; last_read_at: string; last_used_pct: number; held_back_points: number };
}

function rowsOf(week: ChatgptWeek): ChatgptWeekRow[] {
  const day = week.resetAt.slice(0, 'YYYY-MM-DD'.length);
  const detail = { reset_at: week.resetAt, last_read_at: week.readAt, last_used_pct: week.lastUsedPercent, held_back_points: week.heldBackPoints };
  return [
    { metric: 'chatgpt_week_used_pct', day, value: week.usedPercent, detail },
    { metric: 'chatgpt_week_unused_points', day, value: week.unusedPoints, detail },
  ];
}

export interface ChatgptWeekReporterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  post: (rows: ChatgptWeekRow[]) => Promise<void>;
}

export function createChatgptWeekReporter(deps: ChatgptWeekReporterDeps): () => Promise<void> {
  let reported: string | undefined;
  let lastError: string | undefined;
  return async () => {
    try {
      const weeks = endedWeeks(deps.db, deps.now());
      const newest = weeks[0]?.resetAt;
      if (newest === undefined || newest === reported) return;
      await deps.post(weeks.flatMap(rowsOf));
      reported = newest;
      lastError = undefined;
    } catch (error) {
      const message = errorMessage(error);
      if (message === lastError) return;
      lastError = message;
      appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', payload: { stage: 'chatgpt_week_report', message } });
    }
  };
}
