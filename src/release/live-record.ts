import { WorkbenchError } from '../clients/workbench.js';
import type { LiveReleaseRecorder } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';

const HTTP_CLIENT_ERROR = 400;
const HTTP_SERVER_ERROR = 500;
const PASSING_CLIENT_ERRORS: readonly number[] = [408, 429];

export interface LiveRecordInput {
  projectId: string;
  releaseId: string;
  commit: string;
  shipped: readonly string[];
}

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
