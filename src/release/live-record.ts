/**
 * BULLPEN-201: after a release is live, tells Workbench which commits it carries. Workbench only meets `commit_live` and
 * `finished_live` waits from such a record, so without it every ticket parked on a commit stays blocked after it ships.
 */
import { WorkbenchError } from '../clients/workbench.js';
import type { LiveReleaseRecorder } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';

const HTTP_CLIENT_ERROR = 400;
const HTTP_SERVER_ERROR = 500;
/** Client-error statuses that pass with time (timeout, rate limit), so they are retried. */
const PASSING_CLIENT_ERRORS: readonly number[] = [408, 429];

export interface LiveRecordInput {
  projectId: string;
  releaseId: string;
  /** The released commit. */
  commit: string;
  /** The main commits the release shipped. */
  shipped: readonly string[];
}

/** `refused` will not succeed on a retry (Workbench turned the request down); `retry` may. */
export type LiveRecordOutcome = { state: 'recorded' } | { state: 'retry' | 'refused'; message: string };

export async function recordLive(record: LiveReleaseRecorder, input: LiveRecordInput): Promise<LiveRecordOutcome> {
  const covers = [...new Set([input.commit, ...input.shipped])];
  try {
    await record({ projectId: input.projectId, commitSha: input.commit, releaseId: input.releaseId, covers });
    return { state: 'recorded' };
  } catch (error) {
    const refused = error instanceof WorkbenchError && error.status >= HTTP_CLIENT_ERROR && error.status < HTTP_SERVER_ERROR && !PASSING_CLIENT_ERRORS.includes(error.status);
    return { state: refused ? 'refused' : 'retry', message: errorMessage(error) };
  }
}
