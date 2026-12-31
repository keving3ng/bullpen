import { errorMessage } from './errors.js';
import { tryWithLimit } from './retry-limit.js';
import type { RetryLimit, RetryStore } from './retry-limit.js';

export type OutboxAnswer = 'settled' | 'kept' | 'unanswered';

export interface OutboxPost {
  key: string;
  lost: string;
  send(): Promise<OutboxAnswer>;
  giveUp(): void;
}

export interface OutboxLane {
  pending(limit: number): readonly OutboxPost[];
  tell(message: string): void;
}

export interface WorkbenchOutbox {
  add(lane: OutboxLane): void;
  flush(): Promise<void>;
}

const BATCH_SIZE = 50;
const POST_LIMIT: RetryLimit = { tries: 10_000, within: 7 * 24 * 60 * 60 * 1000, atLeast: 30 };

class NotSettled extends Error {
  constructor(readonly answer: Exclude<OutboxAnswer, 'settled'>) {
    super(`the post was ${answer}`);
    this.name = 'NotSettled';
  }
}

async function requireSettled(post: OutboxPost): Promise<void> {
  const answer = await post.send();
  if (answer !== 'settled') throw new NotSettled(answer);
}

async function sendPost(retries: RetryStore, post: OutboxPost): Promise<OutboxAnswer> {
  const { key, lost } = post;
  const outcome = await tryWithLimit(retries, { key, lost, limit: POST_LIMIT, isRetryable: (cause) => cause instanceof NotSettled, run: () => requireSettled(post) });
  if (outcome.kind === 'ok') return 'settled';
  if (outcome.kind !== 'refused' && outcome.unsaid !== undefined) retries.reportError(`could not say what is lost with ${key}: ${outcome.unsaid}`);
  if (outcome.kind === 'gave_up') {
    post.giveUp();
    return 'settled';
  }
  if (outcome.cause instanceof NotSettled) return outcome.cause.answer;
  throw outcome.cause;
}

async function sendBatch(retries: RetryStore, posts: readonly OutboxPost[]): Promise<number | 'unanswered'> {
  let settled = 0;
  for (const post of posts) {
    const answer = await sendPost(retries, post);
    if (answer === 'unanswered') return answer;
    if (answer === 'settled') settled += 1;
  }
  return settled;
}

async function drain(retries: RetryStore, lane: OutboxLane): Promise<boolean> {
  let sent: number | 'unanswered';
  do sent = await sendBatch(retries, lane.pending(BATCH_SIZE));
  while (sent === BATCH_SIZE);
  return sent !== 'unanswered';
}

async function drainSafely(retries: RetryStore, lane: OutboxLane): Promise<boolean> {
  try {
    return await drain(retries, lane);
  } catch (error) {
    lane.tell(`outbox not read: ${errorMessage(error)}`);
    return false;
  }
}

async function drainEach(retries: RetryStore, lanes: readonly OutboxLane[]): Promise<OutboxLane[]> {
  const answering: OutboxLane[] = [];
  for (const lane of lanes) {
    if (await drainSafely(retries, lane)) answering.push(lane);
  }
  return answering;
}

export function createWorkbenchOutbox(retries: RetryStore): WorkbenchOutbox {
  const lanes: OutboxLane[] = [];
  let round: Promise<void> | undefined;
  let again = false;

  const postAll = async (): Promise<void> => {
    let answering = lanes;
    do {
      again = false;
      answering = await drainEach(retries, answering);
    } while (again && answering.length > 0);
  };

  return {
    add: (lane) => { lanes.push(lane); },
    flush: () => {
      if (round !== undefined) {
        again = true;
        return round;
      }
      round = postAll().finally(() => { round = undefined; });
      return round;
    },
  };
}
