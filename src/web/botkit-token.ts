import type { DatabaseSync } from 'node:sqlite';
import { TimeoutError, withTimeout } from '../async.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const BOTKIT_TOKEN = 'botkit-api-token';
const ATTEMPTS = 2;
/** BULLPEN-206: a tight limit per read, so a slow vault answers botkit with 503 (which botkit retries) instead of hanging. */
const ATTEMPT_LIMIT_MS = 3_000;
const MISSING_CODE = 'vault_secret_missing';
const WEB_ACTOR = 'bullpen';

export interface BotkitTokenDeps {
  db: DatabaseSync;
  redactor: Redactor;
  getSecret: (name: typeof BOTKIT_TOKEN) => Promise<string>;
  now: () => number;
}

/** The vault error code carried by a thrown error, or undefined. Read by shape, so this file needs no secrets import. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/** The failure as the log names it. The token itself is never logged. */
function failureCode(error: unknown): string {
  if (error instanceof TimeoutError) return 'timeout';
  return errorCode(error) ?? 'unknown';
}

function recordFailure(deps: BotkitTokenDeps, attempt: number, elapsedMs: number, error: unknown): void {
  appendEvent(deps.db, deps.redactor, {
    actor: WEB_ACTOR,
    kind: 'error',
    payload: { stage: 'botkit_token', attempt, elapsed_ms: elapsedMs, code: failureCode(error) },
  });
}

type AttemptOutcome = { kind: 'ok'; token: string | undefined } | { kind: 'failed'; error: unknown };

/** One bounded read. A missing token is a success with no value; any other failure is logged and reported. */
async function attemptRead(deps: BotkitTokenDeps, attempt: number): Promise<AttemptOutcome> {
  const started = deps.now();
  try {
    return { kind: 'ok', token: await withTimeout(deps.getSecret(BOTKIT_TOKEN), ATTEMPT_LIMIT_MS, 'botkit token read') };
  } catch (error) {
    if (errorCode(error) === MISSING_CODE) return { kind: 'ok', token: undefined };
    recordFailure(deps, attempt, deps.now() - started, error);
    return { kind: 'failed', error };
  }
}

/**
 * BULLPEN-206: reads botkit's token with a tight time limit and one retry. A missing token is undefined and is not
 * logged. A failed attempt is logged with its timing and code, never the value. Not cached: each read goes to the vault.
 */
export async function readBotkitToken(deps: BotkitTokenDeps): Promise<string | undefined> {
  let outcome: AttemptOutcome = { kind: 'failed', error: undefined };
  for (let attempt = 1; attempt <= ATTEMPTS && outcome.kind === 'failed'; attempt += 1) {
    outcome = await attemptRead(deps, attempt);
  }
  if (outcome.kind === 'ok') return outcome.token;
  throw outcome.error;
}
