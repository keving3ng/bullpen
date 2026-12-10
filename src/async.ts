// BULLPEN-112: the one home for timers, deadlines, sleeping and serial queues. Do not hand-roll
// `setTimeout` + `clearTimeout`, `Promise.race` deadlines or `x = y.catch(() => undefined)` queues elsewhere.

/** Thrown by `withTimeout` when the deadline passes first. */
export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} took longer than ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** Resolves after `ms`. A sleeper keeps the process alive, as `timers/promises` does. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves after `ms`, or as soon as `signal` aborts. The timer never keeps the process alive and is always cleared. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref();
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal.aborted) return done();
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Settles with `promise`, or rejects with a TimeoutError after `ms`. The timer is cleared either way, so a
 * finished job leaves nothing pending. The work itself is not cancelled: pass an abort
 * signal to it (see `abortAfter`) when it can be stopped.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Like `withTimeout`, but a passed deadline resolves with `fallback` instead of rejecting. */
export async function withTimeoutFallback<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** An AbortController that aborts itself after `ms`. Call `cancel` in a `finally` so a finished job leaves no timer. */
export interface AbortDeadline {
  abort: AbortController;
  cancel(): void;
}

export function abortAfter(ms: number): AbortDeadline {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  return { abort, cancel: () => clearTimeout(timer) };
}

/**
 * Runs tasks one at a time, in call order. `run` returns the task's own result, so a failure reaches the caller
 * that queued it; a failed task never blocks the tasks behind it.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    // The caller of `run` receives the rejection through `result`; the tail only needs to know the task is over.
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Reports an error through `onError`, which must not throw (a DB may be closed at shutdown); if it does, that is ignored. */
export function reportSafely(onError: (error: unknown) => void, error: unknown): void {
  try {
    onError(error);
  } catch {
    // Nothing more can be done with an error report that itself fails.
  }
}
