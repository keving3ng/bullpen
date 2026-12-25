import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { hasRotatedBefore } from './rotate.js';

export const FIRST_ROTATION_DELAY_MS = 60_000;

const CANARY_SECRET = 'rotation-canary';
const ACTOR = 'rotation';
const ERROR_STAGE = 'first_rotation';

export interface FirstRotationDeps {
  db: DatabaseSync;
  redactor: Redactor;
  writes: boolean;
  signal: AbortSignal;
  runJob: () => Promise<unknown>;
  schedule?: (callback: () => void, delayMs: number) => void;
}

function unrefTimeout(callback: () => void, delayMs: number): void {
  setTimeout(callback, delayMs).unref();
}

async function runLogged(deps: FirstRotationDeps): Promise<void> {
  if (deps.signal.aborted) return;
  try {
    await deps.runJob();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: ERROR_STAGE, message } });
  }
}

export function scheduleFirstCanaryRotation(deps: FirstRotationDeps): boolean {
  if (!deps.writes || hasRotatedBefore(deps.db, CANARY_SECRET)) return false;
  const schedule = deps.schedule ?? unrefTimeout;
  schedule(() => {
    void runLogged(deps);
  }, FIRST_ROTATION_DELAY_MS);
  return true;
}
