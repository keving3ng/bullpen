import type { DeliveryRecord } from '../clients/workbench.js';
import type { CoordinatorResult } from './result.js';

/**
 * BULLPEN-140: what a done result reports, as the Workbench delivery receipt. Bullpen delivers to main (a push, a merged
 * pull request or a self-deploy), so the branch is main. Without a commit there is no receipt.
 */

const DELIVERY_BRANCH = 'main';
const UNHEALTHY_PATTERN = /unhealthy|fail|error|rolled back|rollback/i;
const HEALTHY_PATTERN = /pass|healthy|\bok\b|merged/i;
const SUMMARY_MAX_CHARS = 1000;
const EVIDENCE_MAX_CHARS = 1000;

export function healthStatusOf(health: string | undefined): DeliveryRecord['healthStatus'] {
  if (health === undefined) return 'unknown';
  if (UNHEALTHY_PATTERN.test(health)) return 'unhealthy';
  return HEALTHY_PATTERN.test(health) ? 'healthy' : 'unknown';
}

export function deliveryReceiptOf(result: CoordinatorResult): DeliveryRecord | undefined {
  const { commit, release_id: releaseId, url, health } = result.evidence;
  const commitSha = commit?.trim() ?? '';
  if (commitSha === '') return undefined;
  const evidence = [releaseId === undefined ? undefined : `release ${releaseId}`, health === undefined ? undefined : `health: ${health}`].filter((part) => part !== undefined).join('; ');
  return {
    commitSha,
    branch: DELIVERY_BRANCH,
    healthStatus: healthStatusOf(health),
    ...(releaseId === undefined || releaseId === '' ? {} : { releaseId }),
    ...(url !== undefined && /^https?:\/\//.test(url) ? { liveUrl: url } : {}),
    summary: result.summary.slice(0, SUMMARY_MAX_CHARS),
    evidence: evidence.slice(0, EVIDENCE_MAX_CHARS),
  };
}
