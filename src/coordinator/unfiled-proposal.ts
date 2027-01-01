import type { DatabaseSync } from 'node:sqlite';
import { FAILED_TESTS_WARNING } from '../second-agent.js';
import type { Decision } from './finalize.js';
import { deployOnlyOfRun } from './merge-deploy.js';
import { testsFailedInRun } from './run-facts.js';

type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;
type DoneDecision = Extract<Decision, { kind: 'done' }>;

const RELEASE_CAUSES: readonly unknown[] = ['release', 'dependency'];

function failedFilingNote(db: DatabaseSync, runId: string): string | undefined {
  const deployedForEarlierRun = deployOnlyOfRun(db, runId)?.merge === true;
  const last = db.prepare(
    "SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.path') AS path, json_extract(payload, '$.message') AS message FROM events WHERE kind = 'proposal' AND "
      + (deployedForEarlierRun ? 'ticket = (SELECT ticket FROM runs WHERE id = ?)' : "json_extract(payload, '$.runId') = ?")
      + ' ORDER BY id DESC LIMIT 1',
  ).get(runId);
  if (last?.['status'] !== 'failed') return undefined;
  return `Bullpen could not file ${String(last['path'])} in Workbench: ${String(last['message'])}`;
}

function withoutReleaseWait(decision: BlockedDecision): BlockedDecision {
  const { releaseWait, pushConfirmed, ...rest } = decision;
  const waits = releaseWait !== undefined || pushConfirmed === true || RELEASE_CAUSES.includes(decision.cause);
  return waits ? { ...rest, cause: 'verification' } : decision;
}

export function heldDoneWork(db: DatabaseSync, runId: string, { result, testsFailed }: DoneDecision, reason: string): BlockedDecision {
  const failed = testsFailed === true || testsFailedInRun(db, runId);
  return {
    kind: 'blocked',
    cause: 'verification',
    reason: failed ? `${reason}\n${FAILED_TESTS_WARNING}` : reason,
    heldResult: result,
    ...(failed ? { testsFailed: true } : {}),
    ...(result.retro === undefined ? {} : { retro: result.retro }),
  };
}

export function heldForUnfiledProposal(db: DatabaseSync, runId: string, decision: Decision): Decision {
  if (decision.kind !== 'done' && decision.kind !== 'blocked') return decision;
  const note = failedFilingNote(db, runId);
  if (note === undefined) return decision;
  if (decision.kind === 'blocked') return decision.deployRetry === undefined ? { ...withoutReleaseWait(decision), reason: `${decision.reason}\n${note}` } : decision;
  const { commit } = decision.result.evidence;
  const reason = `The work was delivered, but its document was not filed for review: file the document, then close this ticket.\nDetails: ${note}. Commit ${commit ?? 'unknown'}`;
  return { ...heldDoneWork(db, runId, decision, reason), ...(commit === undefined ? {} : { mergedCommit: commit }) };
}
