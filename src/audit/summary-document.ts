import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchDocumentRef } from '../clients/workbench.js';
import type { RunCoverage } from './coverage.js';
import type { FindingCounts } from './findings-lifecycle.js';

/**
 * BULLPEN-301: one summary document, updated in place each run, that Boardroom reads from Workbench. It carries only
 * structured counts and coverage flags: no finding titles, ids, evidence or recommendations.
 */

export const SUMMARY_TITLE = 'Bullpen self-audit lifecycle summary';

export interface SummaryWorkbench {
  createDocument(input: { projectId: string; kind: 'research'; title: string; content: string }): Promise<WorkbenchDocumentRef>;
  updateDocument?(id: string, input: { version: number; title: string; content: string; kind: 'research' }): Promise<WorkbenchDocumentRef>;
  submitDocument(id: string, version: number, revision: number, options?: { routine?: boolean }): Promise<void>;
}

interface StoredSummary {
  doc_id: string;
  version: number;
  revision: number;
}

export function renderSummaryContent(counts: FindingCounts, coverage: RunCoverage, now: Date): string {
  const structured = {
    generated_at: now.toISOString(),
    findings: counts,
    coverage: { runs_in_window: coverage.runsInWindow, runs_available: coverage.runsAvailable, partial: coverage.partial },
  };
  return [
    `# ${SUMMARY_TITLE}`,
    '',
    'Structured counts for Boardroom. No finding titles, ids, evidence or recommendations are included.',
    '',
    '```json',
    JSON.stringify(structured, null, 2),
    '```',
  ].join('\n');
}

function readStoredSummary(db: DatabaseSync): StoredSummary | undefined {
  const row = db.prepare('SELECT doc_id, version, revision FROM audit_summary_document WHERE id = 1').get();
  if (row === undefined) return undefined;
  return { doc_id: String(row['doc_id']), version: Number(row['version']), revision: Number(row['revision']) };
}

function writeStoredSummary(db: DatabaseSync, ref: WorkbenchDocumentRef): void {
  db.prepare(
    'INSERT INTO audit_summary_document (id, doc_id, version, revision) VALUES (1, ?, ?, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET doc_id = excluded.doc_id, version = excluded.version, revision = excluded.revision',
  ).run(ref.id, ref.version, ref.revision);
}

async function refreshSummary(workbench: SummaryWorkbench, stored: StoredSummary, content: string): Promise<WorkbenchDocumentRef> {
  if (workbench.updateDocument === undefined) throw new Error('workbench client cannot update the summary document');
  return workbench.updateDocument(stored.doc_id, { version: stored.version, title: SUMMARY_TITLE, content, kind: 'research' });
}

/** Creates the summary document on first run, then updates it in place and publishes it without review. */
export async function publishSummaryDocument(
  db: DatabaseSync,
  workbench: SummaryWorkbench,
  projectId: string,
  content: string,
): Promise<void> {
  const stored = readStoredSummary(db);
  const ref = stored === undefined
    ? await workbench.createDocument({ projectId, kind: 'research', title: SUMMARY_TITLE, content })
    : await refreshSummary(workbench, stored, content);
  writeStoredSummary(db, ref);
  await workbench.submitDocument(ref.id, ref.version, ref.revision, { routine: true });
}
