import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { readRunFact } from './run-facts.js';
import type { RunFact } from './run-facts.js';

export interface DocsBaseline {
  refsBefore: RunFact<'docsRefsBefore'>;
  gap: RunFact<'docsGap'>;
}

export type OwedCheck =
  | { kind: 'none' }
  | { kind: 'no_project' }
  | { kind: 'main_untouched'; project: ProjectConfig; before: RunFact<'prBefore'> }
  | { kind: 'docs_only'; project: ProjectConfig; baseline: DocsBaseline };

export function wasSaved(fact: { known: true } | { known: false; saved: boolean }): boolean {
  return fact.known || fact.saved;
}

export function readDocsBaseline(db: DatabaseSync, runId: string): DocsBaseline {
  return { refsBefore: readRunFact(db, runId, 'docsRefsBefore'), gap: readRunFact(db, runId, 'docsGap') };
}

export function owedCheck(db: DatabaseSync, runId: string, project: ProjectConfig | undefined): OwedCheck {
  const before = readRunFact(db, runId, 'prBefore');
  const baseline = readDocsBaseline(db, runId);
  const started = db.prepare('SELECT 1 FROM run_attempts WHERE run_id = ?').get(runId) !== undefined;
  const isPull = wasSaved(before) || (started && project !== undefined && deliveryModeOf(project) === 'pr');
  const isDocs = wasSaved(baseline.gap) || (started && (wasSaved(baseline.refsBefore) || project?.kind === 'docs'));
  if (!isPull && !isDocs) return { kind: 'none' };
  if (project === undefined) return { kind: 'no_project' };
  return isPull ? { kind: 'main_untouched', project, before } : { kind: 'docs_only', project, baseline };
}
