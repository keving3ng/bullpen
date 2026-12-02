import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { hasRotatedBefore } from './rotate.js';

/** Wait after startup before the one-off rotation run, so start and readiness are never held up. */
export const FIRST_ROTATION_DELAY_MS = 60_000;

const CANARY_SECRET = 'rotation-canary';
const ACTOR = 'rotation';
const ERROR_STAGE = 'first_rotation';

export interface FirstRotationDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** BULLPEN_ROTATION_WRITES. Off: nothing is scheduled. */
  writes: boolean;
  /** Aborted at shutdown: a run not yet started is skipped. */
  signal: AbortSignal;
  /** Runs the secret-rotation job once (the scheduler's runNow). */
  runJob: () => Promise<unknown>;
  /** Timer; default an unref'd setTimeout. */
  schedule?: (callback: () => void, delayMs: number) => void;
}

function unrefTimeout(callback: () => void, delayMs: number): void {
  setTimeout(callback, delayMs).unref();
}

/** Never rejects: a failure is logged as an `error` event (stage `first_rotation`). */
async function runLogged(deps: FirstRotationDeps): Promise<void> {
  if (deps.signal.aborted) return;
  try {
    await deps.runJob();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: ERROR_STAGE, message } });
  }
}

/**
 * Right after a deploy, proves the canary write path once: when writes are on and the event log holds
 * no successful canary rotation, the secret-rotation job runs once after FIRST_ROTATION_DELAY_MS (its
 * "never rotated -> due" rule rotates the canary at any age). Returns whether a run was scheduled;
 * never blocks and never throws into startup. Afterwards the daily schedule and age rule apply.
 */
export function scheduleFirstCanaryRotation(deps: FirstRotationDeps): boolean {
  if (!deps.writes || hasRotatedBefore(deps.db, CANARY_SECRET)) return false;
  const schedule = deps.schedule ?? unrefTimeout;
  schedule(() => {
    void runLogged(deps);
  }, FIRST_ROTATION_DELAY_MS);
  return true;
}
