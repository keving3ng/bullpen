import { errorMessage } from './errors.js';

export type OutboxAnswer = 'settled' | 'kept' | 'unanswered';

type OutboxPost = () => Promise<OutboxAnswer>;

export interface OutboxLane {
  pending(limit: number): readonly OutboxPost[];
  tell(message: string): void;
}

export interface WorkbenchOutbox {
  add(lane: OutboxLane): void;
  flush(): Promise<void>;
}

const BATCH_SIZE = 50;

async function sendBatch(posts: readonly OutboxPost[]): Promise<number | 'unanswered'> {
  let settled = 0;
  for (const post of posts) {
    const answer = await post();
    if (answer === 'unanswered') return answer;
    if (answer === 'settled') settled += 1;
  }
  return settled;
}

async function drain(lane: OutboxLane): Promise<boolean> {
  let sent: number | 'unanswered';
  do sent = await sendBatch(lane.pending(BATCH_SIZE));
  while (sent === BATCH_SIZE);
  return sent !== 'unanswered';
}

async function drainSafely(lane: OutboxLane): Promise<boolean> {
  try {
    return await drain(lane);
  } catch (error) {
    lane.tell(`outbox not read: ${errorMessage(error)}`);
    return false;
  }
}

async function drainEach(lanes: readonly OutboxLane[]): Promise<OutboxLane[]> {
  const answering: OutboxLane[] = [];
  for (const lane of lanes) {
    if (await drainSafely(lane)) answering.push(lane);
  }
  return answering;
}

export function createWorkbenchOutbox(): WorkbenchOutbox {
  const lanes: OutboxLane[] = [];
  let round: Promise<void> | undefined;
  let again = false;

  const postAll = async (): Promise<void> => {
    let answering = lanes;
    do {
      again = false;
      answering = await drainEach(answering);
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
