import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from './redact.js';

/**
 * BULLPEN-169: the morning brief and weekly digest Kevin gets are the big picture only. The full detail they were
 * built from is kept here, next to the summary that was sent, so Leon answers "details" or "more on X" from it
 * without rebuilding anything. It is never sent unprompted.
 */

export type ReportKind = 'brief' | 'digest';

export interface StoredReport {
  kind: ReportKind;
  /** When the summary was sent (ISO). */
  at: string;
  summary: string;
  detail: string;
}

/** Reports kept; older ones are dropped (a follow-up is about the latest few). */
const KEEP_REPORTS = 30;

export function recordReport(db: DatabaseSync, redactor: Redactor, report: StoredReport): void {
  db.prepare('INSERT INTO report_details (kind, at, summary, detail) VALUES (?, ?, ?, ?)')
    .run(report.kind, report.at, redactor.redact(report.summary), redactor.redact(report.detail));
  db.prepare('DELETE FROM report_details WHERE id NOT IN (SELECT id FROM report_details ORDER BY id DESC LIMIT ?)').run(KEEP_REPORTS);
}

/** The latest stored report, of one kind or of either. */
export function latestReport(db: DatabaseSync, kind?: ReportKind): StoredReport | undefined {
  const row = kind === undefined
    ? db.prepare('SELECT kind, at, summary, detail FROM report_details ORDER BY id DESC LIMIT 1').get()
    : db.prepare('SELECT kind, at, summary, detail FROM report_details WHERE kind = ? ORDER BY id DESC LIMIT 1').get(kind);
  if (row === undefined) return undefined;
  return { kind: row['kind'] === 'digest' ? 'digest' : 'brief', at: String(row['at']), summary: String(row['summary']), detail: String(row['detail']) };
}
