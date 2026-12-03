import { getSelfDeploy } from './submit.js';
import type { KegConnection, SelfDeployStatus } from './submit.js';

/** Every 20 s for up to 15 min: Keg's build, deploy and 5-minute health watch. */
export const DEFAULT_POLL_INTERVAL_MS = 20_000;
export const DEFAULT_POLL_TIMEOUT_MS = 15 * 60 * 1000;

export const SUCCEEDED = 'succeeded';
export const PENDING_APPROVAL = 'pending_approval';
/** Keg's terminal failure states (contract §3). */
export const FAILED_STATES: readonly string[] = ['rejected', 'rolled_back', 'failed', 'superseded'];

export interface PollSettings {
  intervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * How a self-deploy ended for this script: live (`succeeded`), parked on Kevin's tap
 * (`pending_approval`), a terminal failure, or still running when the deadline passed.
 */
export type SelfDeployOutcome =
  | { kind: 'succeeded'; status: SelfDeployStatus }
  | { kind: 'pending_approval'; status: SelfDeployStatus }
  | { kind: 'failed'; status: SelfDeployStatus }
  | { kind: 'timed_out'; lastState: string };

export function outcomeOf(status: SelfDeployStatus): SelfDeployOutcome | undefined {
  if (status.state === SUCCEEDED) return { kind: 'succeeded', status };
  if (status.state === PENDING_APPROVAL) return { kind: 'pending_approval', status };
  if (FAILED_STATES.includes(status.state)) return { kind: 'failed', status };
  return undefined;
}

/** One poll; a Keg error (restart, outage) is not an outcome, so the next poll tries again. */
async function pollOnce(connection: KegConnection, id: string, fetchFn: typeof fetch): Promise<SelfDeployStatus | undefined> {
  try {
    return await getSelfDeploy(connection, id, fetchFn);
  } catch {
    return undefined;
  }
}

/** Polls `GET .../self-deploys/<id>` until an outcome or the deadline. */
export async function awaitSelfDeployOutcome(
  connection: KegConnection,
  id: string,
  initialState: string,
  fetchFn: typeof fetch,
  poll: PollSettings,
): Promise<SelfDeployOutcome> {
  const deadline = poll.now() + poll.timeoutMs;
  let lastState = initialState;
  while (poll.now() < deadline) {
    await poll.sleep(poll.intervalMs);
    const status = await pollOnce(connection, id, fetchFn);
    if (status === undefined) continue;
    lastState = status.state;
    const outcome = outcomeOf(status);
    if (outcome !== undefined) return outcome;
  }
  return { kind: 'timed_out', lastState };
}

const NO_REASON = 'no reason given';

/** Why a failed self-deploy failed: Keg's code (e.g. self_deploy_frozen, stale_base) first, then the watch reason or error. */
export function failureReason(status: SelfDeployStatus): string {
  const detail = status.watch_reason ?? status.error;
  if (status.code === null) return detail ?? NO_REASON;
  if (detail === null) return status.code;
  return `${status.code}: ${detail}`;
}
