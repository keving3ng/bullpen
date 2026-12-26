import type { DatabaseSync } from 'node:sqlite';
import { TimeoutError, withTimeout } from '../async.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const BOTKIT_TOKEN = 'botkit-api-token';
const ATTEMPTS = 2;
const ATTEMPT_LIMIT_MS = 3_000;
const MISSING_CODE = 'vault_secret_missing';
const TOKEN_TTL_MS = 5 * 60_000;
const FAILURE_LOG_INTERVAL_MS = 5 * 60_000;
const WEB_ACTOR = 'bullpen';

export interface BotkitTokenDeps {
  db: DatabaseSync;
  redactor: Redactor;
  getSecret: (name: typeof BOTKIT_TOKEN) => Promise<string>;
  now: () => number;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function failureCode(error: unknown): string {
  if (error instanceof TimeoutError) return 'timeout';
  return errorCode(error) ?? 'unknown';
}

type RecordFailure = (attempt: number, elapsedMs: number, error: unknown) => void;

function failureCause(error: unknown): { cause?: string } {
  if (typeof error !== 'object' || error === null || !('failureKind' in error)) return {};
  return typeof error.failureKind === 'string' ? { cause: error.failureKind } : {};
}

function recordFailure(deps: BotkitTokenDeps, attempt: number, elapsedMs: number, error: unknown, suppressed = 0): void {
  appendEvent(deps.db, deps.redactor, {
    actor: WEB_ACTOR,
    kind: 'error',
    payload: { stage: 'botkit_token', attempt, elapsed_ms: elapsedMs, code: failureCode(error), ...failureCause(error), ...(suppressed === 0 ? {} : { suppressed }) },
  });
}

type AttemptOutcome = { kind: 'ok'; token: string | undefined } | { kind: 'failed'; error: unknown };

async function attemptRead(deps: BotkitTokenDeps, attempt: number, record: RecordFailure): Promise<AttemptOutcome> {
  const started = deps.now();
  try {
    return { kind: 'ok', token: await withTimeout(deps.getSecret(BOTKIT_TOKEN), ATTEMPT_LIMIT_MS, 'botkit token read') };
  } catch (error) {
    if (errorCode(error) === MISSING_CODE) return { kind: 'ok', token: undefined };
    record(attempt, deps.now() - started, error);
    return { kind: 'failed', error };
  }
}

export async function readBotkitToken(
  deps: BotkitTokenDeps,
  record: RecordFailure = (attempt, elapsedMs, error) => recordFailure(deps, attempt, elapsedMs, error),
): Promise<string | undefined> {
  let outcome: AttemptOutcome = { kind: 'failed', error: undefined };
  for (let attempt = 1; attempt <= ATTEMPTS && outcome.kind === 'failed'; attempt += 1) {
    outcome = await attemptRead(deps, attempt, record);
  }
  if (outcome.kind === 'ok') return outcome.token;
  throw outcome.error;
}

export class BotkitTokenUnavailableError extends Error {
  constructor(cause: unknown) {
    super('the botkit token could not be read', { cause });
    this.name = 'BotkitTokenUnavailableError';
  }
}

function limitedRecorder(deps: BotkitTokenDeps): () => RecordFailure {
  let quietUntil = 0;
  let suppressed = 0;
  return () => {
    const loud = deps.now() >= quietUntil;
    return (attempt, elapsedMs, error) => {
      if (!loud) {
        suppressed += 1;
        return;
      }
      quietUntil = deps.now() + FAILURE_LOG_INTERVAL_MS;
      recordFailure(deps, attempt, elapsedMs, error, suppressed);
      suppressed = 0;
    };
  };
}

export function createBotkitTokenReader(deps: BotkitTokenDeps): () => Promise<string | undefined> {
  const recorder = limitedRecorder(deps);
  let cached: { token: string; expiresAt: number } | undefined;
  let inFlight: Promise<string | undefined> | undefined;

  async function refresh(): Promise<string | undefined> {
    const startedAt = deps.now();
    try {
      const token = await readBotkitToken(deps, recorder());
      cached = token === undefined ? undefined : { token, expiresAt: startedAt + TOKEN_TTL_MS };
      return token;
    } catch (error) {
      throw new BotkitTokenUnavailableError(error);
    }
  }

  return async () => {
    if (cached !== undefined && deps.now() < cached.expiresAt) return cached.token;
    inFlight ??= refresh().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}
