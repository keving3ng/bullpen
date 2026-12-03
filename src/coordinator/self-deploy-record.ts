import { z } from 'zod';
import { failureReason, outcomeOf } from '../selfdeploy/await-outcome.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import type { Decision } from './finalize.js';
import type { CoordinatorResult } from './result.js';
import { readCoordinatorJson } from './result.js';

/** A bullpen run whose coordinator died with the container while Keg deployed: Bullpen finishes it from Keg's record. */
export const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';
/** Keg unreachable for this long while a self-deploy awaits: the ticket is blocked for verification. */
export const SELF_DEPLOY_UNREACHABLE_LIMIT_MS = 60 * 60 * 1000;

const SelfDeployRecord = z.object({
  self_deploy_id: z.string().regex(/^[0-9a-f]{32}$/),
  ticket: z.string().min(1),
  commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
});

/**
 * The self_deploy_id `npm run self-deploy` recorded in the run dir, when the file is a valid record
 * for this ticket. The file is coordinator-written: Keg's own view is checked against the ticket too.
 */
export function readSelfDeployId(path: string, ticket: string): string | undefined {
  const parsed = SelfDeployRecord.safeParse(readCoordinatorJson(path));
  if (!parsed.success || parsed.data.ticket !== ticket) return undefined;
  return parsed.data.self_deploy_id;
}

function blocked(reason: string): Decision {
  return { kind: 'blocked', reason };
}

function succeededDecision(status: SelfDeployStatus): Decision {
  if (status.release_id === null) return blocked(`self-deploy ${status.id} succeeded but Keg reported no release_id`);
  const evidence: CoordinatorResult['evidence'] = { release_id: status.release_id, health: `watch ${status.watch_result ?? 'unknown'}` };
  if (status.commit_sha !== null) evidence.commit = status.commit_sha;
  const result: CoordinatorResult = { status: 'done', summary: `Self-deploy ${status.id} succeeded; Bullpen finished the run from Keg's record after a restart.`, evidence };
  return { kind: 'done', result };
}

/**
 * The run's decision from Keg's view, exactly as the self-deploy script would have reported it, or
 * undefined while Keg is still working (queued, building, deploying, watching, ...).
 */
export function selfDeployDecision(status: SelfDeployStatus, ticket: string): Decision | undefined {
  if (status.workbench_task_id !== ticket) return blocked(`self-deploy ${status.id} belongs to ticket ${String(status.workbench_task_id)}, not ${ticket}`);
  const outcome = outcomeOf(status);
  if (outcome === undefined) return undefined;
  if (outcome.kind === 'succeeded') return succeededDecision(status);
  if (outcome.kind === 'pending_approval') {
    return { kind: 'blocked', reason: `self-deploy waiting for Kevin's approval (keg-stamper): ${status.id}`, cause: 'user_input' };
  }
  return blocked(`self-deploy ${status.state}: ${failureReason(status)} (${status.id})`);
}
