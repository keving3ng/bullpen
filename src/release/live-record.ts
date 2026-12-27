import { WorkbenchError } from '../clients/workbench.js';
import type { ConfirmedTickets, LiveReleaseRecorder } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';

const HTTP_CLIENT_ERROR = 400;
const HTTP_SERVER_ERROR = 500;
const PASSING_CLIENT_ERRORS: readonly number[] = [408, 429];

export interface LiveRecordInput {
  projectId: string;
  releaseId: string;
  commit: string;
  shipped: readonly string[];
  confirmed: (() => ConfirmedTickets) | undefined;
}

export type LiveRecordOutcome = { state: 'recorded'; closed: readonly string[] } | { state: 'retry' | 'refused'; message: string };

async function sendRecord(record: LiveReleaseRecorder, input: LiveRecordInput, confirmed: LiveRecordInput['confirmed']): Promise<LiveRecordOutcome> {
  const covers = [...new Set([input.commit, ...input.shipped])];
  let sent: ConfirmedTickets = {};
  const atSend = confirmed === undefined ? {} : { confirmed: () => (sent = confirmed()) };
  try {
    const closed = await record({ projectId: input.projectId, commitSha: input.commit, releaseId: input.releaseId, covers, ...atSend });
    return { state: 'recorded', closed: closed.filter((ticket) => Object.hasOwn(sent, ticket)) };
  } catch (error) {
    const refused = error instanceof WorkbenchError && error.status >= HTTP_CLIENT_ERROR && error.status < HTTP_SERVER_ERROR && !PASSING_CLIENT_ERRORS.includes(error.status);
    return { state: refused ? 'refused' : 'retry', message: errorMessage(error) };
  }
}

export async function recordLive(record: LiveReleaseRecorder, input: LiveRecordInput): Promise<LiveRecordOutcome> {
  const outcome = await sendRecord(record, input, input.confirmed);
  return outcome.state === 'refused' && input.confirmed !== undefined ? sendRecord(record, input, undefined) : outcome;
}
