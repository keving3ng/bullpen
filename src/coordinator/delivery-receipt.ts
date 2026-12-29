import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryRecord } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Decision } from './finalize.js';
import type { CoordinatorResult } from './result.js';
import { readRunFact } from './run-facts.js';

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

type Merged = Pick<DeliveryRecord, 'commitSha' | 'healthStatus' | 'releaseId' | 'liveUrl' | 'summary' | 'evidence'>;

function doneReceipt(result: CoordinatorResult): Merged | undefined {
  const { commit, release_id: releaseId, url, health } = result.evidence;
  const commitSha = commit?.trim().toLowerCase() ?? '';
  if (commitSha === '') return undefined;
  const evidence = [releaseId === undefined ? undefined : `release ${releaseId}`, health === undefined ? undefined : `health: ${health}`].filter((part) => part !== undefined).join('; ');
  return {
    commitSha,
    healthStatus: healthStatusOf(health),
    ...(releaseId === undefined || releaseId === '' ? {} : { releaseId }),
    ...(url !== undefined && /^https?:\/\//.test(url) ? { liveUrl: url } : {}),
    summary: result.summary,
    evidence,
  };
}

function waitingReceipt(decision: Extract<Decision, { kind: 'blocked' }>): Merged | undefined {
  const commitSha = decision.releaseWait ?? decision.mergedCommit ?? decision.releaseCommit;
  return commitSha === undefined ? undefined : { commitSha, healthStatus: 'unknown', summary: decision.reason, evidence: 'merged, waiting for its release' };
}

export function isUntested(db: DatabaseSync, runId: string, project: ProjectConfig): boolean {
  const tests = readRunFact(db, runId, 'testsPassed');
  return project.testCommand.length > 0 && !(tests.known && tests.value);
}

export function deliveryReceiptOf(decision: Decision): DeliveryRecord | undefined {
  if (decision.kind !== 'done' && decision.kind !== 'blocked') return undefined;
  const merged = decision.kind === 'done' ? doneReceipt(decision.result) : waitingReceipt(decision);
  if (merged === undefined) return undefined;
  return { ...merged, branch: DELIVERY_BRANCH, summary: merged.summary.slice(0, SUMMARY_MAX_CHARS), evidence: merged.evidence.slice(0, EVIDENCE_MAX_CHARS) };
}
