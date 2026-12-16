/**
 * BULLPEN-201: how often Bullpen's releases need Kevin's approval, over a rolling 30 days. Target: 1% or fewer.
 *
 * Each read of Keg's self-deploy list (the release job's look, the morning brief, the weekly digest) is recorded in
 * `self_deploy_outcomes`, since Keg lists only its newest 50. A release is a self-deploy that reached `deploying` or
 * that Keg held for Kevin's tap; it asked Kevin when he approved it, rejected it, or it waited for him (sticky: a held
 * one that ended superseded still asked). The weekly digest shows the rate, and the reasons Keg gave when it is over.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';

export const APPROVAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Kevin's target: his approval on at most 1% of releases. */
export const APPROVAL_TARGET = 0.01;
const DEPLOYED_STATES: readonly string[] = ['deploying', 'watching', 'succeeded', 'rolled_back'];
const ASKED_STATES: readonly string[] = ['pending_approval', 'approved', 'rejected'];
const UNKNOWN_REASON = 'no reason from Keg';

/** Records (or updates) each self-deploy Keg listed. Never throws: the rate is a report, not a gate. */
export function recordSelfDeploys(db: DatabaseSync, rows: readonly KegSelfDeployRow[]): void {
  const upsert = db.prepare(`INSERT INTO self_deploy_outcomes (id, created_at, state, classification, deployed, asked_kevin) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET state = excluded.state, classification = COALESCE(excluded.classification, classification),
      deployed = MAX(deployed, excluded.deployed), asked_kevin = MAX(asked_kevin, excluded.asked_kevin)`);
  for (const row of rows) {
    try {
      const asked = row.approved || ASKED_STATES.includes(row.state);
      upsert.run(row.id, new Date(row.createdAtMs).toISOString(), row.state, row.classification, DEPLOYED_STATES.includes(row.state) ? 1 : 0, asked ? 1 : 0);
    } catch {
      // A row Bullpen cannot store is left out of the rate.
    }
  }
}

export interface ApprovalRate {
  releases: number;
  asked: number;
  /** Keg's classification of each release that asked Kevin, with how many. */
  reasons: Array<{ reason: string; count: number }>;
}

/** The releases of the last 30 days and how many asked Kevin. */
export function approvalRate(db: DatabaseSync, now: Date): ApprovalRate {
  const since = new Date(now.getTime() - APPROVAL_WINDOW_MS).toISOString();
  const totals = db.prepare('SELECT COUNT(*) AS releases, COALESCE(SUM(asked_kevin), 0) AS asked FROM self_deploy_outcomes WHERE created_at >= ? AND (deployed = 1 OR asked_kevin = 1)').get(since);
  const reasons = db
    .prepare('SELECT classification, COUNT(*) AS n FROM self_deploy_outcomes WHERE created_at >= ? AND asked_kevin = 1 GROUP BY classification ORDER BY n DESC, classification')
    .all(since)
    .map((raw) => ({ reason: typeof raw['classification'] === 'string' && raw['classification'] !== '' ? raw['classification'] : UNKNOWN_REASON, count: Number(raw['n']) }));
  return { releases: Number(totals?.['releases'] ?? 0), asked: Number(totals?.['asked'] ?? 0), reasons };
}

function percent(part: number, whole: number): string {
  const value = (part / whole) * 100;
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

/** The weekly digest's line: the rate against the 1% target and, when it is over, why Keg asked. */
export function approvalRateLine(rate: ApprovalRate): string {
  if (rate.releases === 0) return 'Releases: none in the last 30 days, so none needed your approval.';
  const head = `Releases: ${rate.releases} in the last 30 days; ${rate.asked} needed your approval (${percent(rate.asked, rate.releases)}`;
  if (rate.asked / rate.releases <= APPROVAL_TARGET) return `${head}, within the 1% target).`;
  const why = rate.reasons.map(({ reason, count }) => `${count} ${reason}`).join(', ');
  return `${head}, over the 1% target). Why Keg asked: ${why}.`;
}
