import type { DatabaseSync } from 'node:sqlite';
import { reportSafely } from '../async.js';
import { queueView } from './decision-queue.js';

const DECISION_COUNT_CHECK_MS = 60 * 1000;
const DECISION_COUNT_REPEAT_MS = 60 * 60 * 1000;

export interface DecisionCountDeps {
  db: DatabaseSync;
  now: () => Date;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface WrittenCount {
  count: number;
  at: number;
}

function writeWhenDue(deps: DecisionCountDeps, last: WrittenCount | undefined): WrittenCount {
  const now = deps.now();
  const view = queueView(deps.db, now);
  const count = view.waiting.length + view.open.length;
  if (last !== undefined && last.count === count && now.getTime() - last.at < DECISION_COUNT_REPEAT_MS) return last;
  console.log(`bullpen: decisions waiting on Kevin: ${count}`);
  return { count, at: now.getTime() };
}

export async function runDecisionCountLog(deps: DecisionCountDeps, signal: AbortSignal, onError: (error: unknown) => void): Promise<void> {
  let written: WrittenCount | undefined;
  while (!signal.aborted) {
    try {
      written = writeWhenDue(deps, written);
    } catch (error) {
      reportSafely(onError, error);
    }
    await deps.sleep(DECISION_COUNT_CHECK_MS, signal);
  }
}
