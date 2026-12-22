import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Finding } from './report.js';

/**
 * BULLPEN-262: a stable identity and a lifecycle for self-audit findings across reports. A finding's identity is its
 * category plus its normalised title, so the same issue filed again keeps one row. A finding is `new` the first time
 * it is filed and `open` each time a later report repeats it. Nothing moves to `resolved` automatically: an audit
 * that does not mention a finding is not evidence that it was fixed, and a missing report is not a resolution.
 * Only `resolveFinding` moves a finding to `resolved`, and it needs a reference to the verification (a ticket id or
 * a commit). A later report that repeats a resolved finding moves it to `reopened`.
 */

export type FindingState = 'new' | 'open' | 'resolved' | 'reopened';

export const FINDING_STATES: readonly FindingState[] = ['new', 'open', 'resolved', 'reopened'];

export type FindingCounts = Record<FindingState, number>;

interface FindingRow {
  state: FindingState;
  reports_seen: number;
}

export function findingFingerprint(finding: Pick<Finding, 'category' | 'title'>): string {
  const normalisedTitle = finding.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return createHash('sha256').update(`${finding.category}|${normalisedTitle}`).digest('hex');
}

function existingRow(db: DatabaseSync, fingerprint: string): FindingRow | undefined {
  const row = db.prepare('SELECT state, reports_seen FROM audit_findings WHERE fingerprint = ?').get(fingerprint);
  if (row === undefined) return undefined;
  return { state: String(row['state']) as FindingState, reports_seen: Number(row['reports_seen']) };
}

function insertFinding(db: DatabaseSync, finding: Finding, fingerprint: string, now: string, docId: string): void {
  db.prepare(
    'INSERT INTO audit_findings (fingerprint, category, title, state, first_seen, last_seen, reports_seen, first_doc_id, last_doc_id) '
      + "VALUES (?, ?, ?, 'new', ?, ?, 1, ?, ?)",
  ).run(fingerprint, finding.category, finding.title, now, now, docId, docId);
}

function repeatFinding(db: DatabaseSync, fingerprint: string, previous: FindingRow, now: string, docId: string): void {
  const nextState: FindingState = previous.state === 'resolved' || previous.state === 'reopened' ? 'reopened' : 'open';
  db.prepare('UPDATE audit_findings SET state = ?, last_seen = ?, reports_seen = ?, last_doc_id = ? WHERE fingerprint = ?')
    .run(nextState, now, previous.reports_seen + 1, docId, fingerprint);
}

/** Records one filed report: each distinct finding is inserted or moved on. A repeat inside one report counts once. */
export function recordFilingFindings(db: DatabaseSync, findings: readonly Finding[], now: Date, docId: string): void {
  const nowIso = now.toISOString();
  const seen = new Set<string>();
  for (const finding of findings) {
    const fingerprint = findingFingerprint(finding);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const previous = existingRow(db, fingerprint);
    if (previous === undefined) insertFinding(db, finding, fingerprint, nowIso, docId);
    else repeatFinding(db, fingerprint, previous, nowIso, docId);
  }
}

/**
 * Records that a finding was fixed. `verifiedBy` is required: a ticket id or commit that shows the fix. Returns
 * false when no finding has that fingerprint.
 */
export function resolveFinding(db: DatabaseSync, fingerprint: string, now: Date, verifiedBy: string): boolean {
  if (verifiedBy.trim() === '') throw new Error('resolveFinding needs a verification reference');
  const result = db
    .prepare("UPDATE audit_findings SET state = 'resolved', resolved_at = ?, verified_by = ? WHERE fingerprint = ?")
    .run(now.toISOString(), verifiedBy, fingerprint);
  return Number(result.changes) > 0;
}

/** Counts by state only: no titles, ids or evidence, so the read surface stays redacted. */
export function findingCounts(db: DatabaseSync): FindingCounts {
  const counts: FindingCounts = { new: 0, open: 0, resolved: 0, reopened: 0 };
  const rows = db.prepare('SELECT state, COUNT(*) AS n FROM audit_findings GROUP BY state').all();
  for (const row of rows) {
    const state = String(row['state']);
    if (isFindingState(state)) counts[state] = Number(row['n']);
  }
  return counts;
}

function isFindingState(state: string): state is FindingState {
  return FINDING_STATES.some((known) => known === state);
}
