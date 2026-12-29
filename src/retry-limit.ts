import { errorMessage } from './errors.js';

export interface RetryLimit {
  tries: number;
  gaveUp: (cause: unknown, tries: number) => Promise<void> | void;
}

export interface LimitedTry<T> {
  triesBefore: number;
  limit: RetryLimit;
  isRetryable: (cause: unknown) => boolean;
  run: () => Promise<T>;
}

export type TryOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'refused'; cause: unknown }
  | { kind: 'again'; tries: number; cause: unknown; unsaid?: string }
  | { kind: 'gave_up'; tries: number; cause: unknown };

function requireLimit(limit: RetryLimit): void {
  if (!Number.isSafeInteger(limit?.tries) || limit.tries < 1) throw new TypeError('a retry needs a limit of 1 or more tries');
  if (typeof limit.gaveUp !== 'function') throw new TypeError('a retry needs a gave-up handler');
}

export async function tryWithLimit<T>({ triesBefore, limit, isRetryable, run }: LimitedTry<T>): Promise<TryOutcome<T>> {
  requireLimit(limit);
  let cause: unknown;
  try {
    return { kind: 'ok', value: await run() };
  } catch (error) {
    cause = error;
  }
  if (!isRetryable(cause)) return { kind: 'refused', cause };
  const tries = triesBefore + 1;
  if (tries < limit.tries) return { kind: 'again', tries, cause };
  try {
    await limit.gaveUp(cause, tries);
  } catch (error) {
    return { kind: 'again', tries, cause, unsaid: errorMessage(error) };
  }
  return { kind: 'gave_up', tries, cause };
}
