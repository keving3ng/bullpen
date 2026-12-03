import type { DatabaseSync } from 'node:sqlite';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { MAX_SNAPSHOT_BYTES, validateOfficeSnapshot } from './snapshot-schema.js';
import type { OfficeSnapshot } from './snapshot-schema.js';

/**
 * Pushes the office snapshot to kgeng.dev: PUT <origin>/api/cms/bullpen-snapshot with the CMS bearer
 * secret. The body is validated locally first and an invalid one is never sent. A body identical to the
 * last accepted one (ignoring the times that merely say "now") is skipped for 25 minutes, so the site
 * still hears from Bullpen well inside its 90-minute staleness window. Triggers are never dropped: one
 * that arrives during a push is coalesced into a single trailing push, at least 5 s after the last attempt
 * and 60 s after a 429, 503 or network failure. A failure logs an `error` event (a step name and a status
 * code, nothing else) when it changes, or hourly while it repeats; it never throws or notifies Kevin.
 */

const SNAPSHOT_PATH = '/api/cms/bullpen-snapshot';
const PUSH_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const DEDUPE_WINDOW_MS = 25 * 60 * 1000;
/** The site allows 60 PUTs a minute; Bullpen keeps at least this long between attempts. */
const MIN_GAP_MS = 5_000;
/** After a 429, 503 or network failure nothing is sent for this long. */
const BACKOFF_MS = 60_000;
/** A failure that stays the same is logged again only after this long. */
const REPEAT_LOG_MS = 60 * 60 * 1000;
const BACKOFF_STATUSES = [429, 503];
const OFFICE_ACTOR = 'office';
const ERROR_STAGE = 'office_snapshot';

export interface SnapshotPushDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** Origin of kgeng.dev (BULLPEN_BLOG_PUBLISH_URL). */
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  now: () => Date;
  snapshot: () => OfficeSnapshot;
  /** Waits (real timers in the app; tests inject their own). */
  sleep?: (ms: number) => Promise<void>;
}

/** Requests a push; resolves when the work it started (including a trailing push) is done. Never rejects. */
export type SnapshotPusher = () => Promise<void>;

interface LastPush {
  key: string;
  at: number;
}

/** The snapshot without the times that only say "now" (generated_at, and any since equal to it): what dedupe compares. */
export function dedupeKeyOf(snapshot: OfficeSnapshot): string {
  const agents = snapshot.agents.map((agent) => (agent.since === snapshot.generated_at ? { ...agent, since: '' } : agent));
  return JSON.stringify({ ...snapshot, generated_at: '', agents });
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function putSnapshot(deps: SnapshotPushDeps, body: string, secret: string): Promise<number> {
  const response = await deps.fetch(`${deps.baseUrl}${SNAPSHOT_PATH}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  const status = response.status;
  try {
    await response.body?.cancel();
  } catch {
    // The status is already read; an unreadable body does not matter.
  }
  return status;
}

/** What one attempt did: `backoff` when the site or network says to slow down. */
type AttemptResult = 'sent' | 'skipped' | 'failed' | 'backoff';

export function createSnapshotPusher(deps: SnapshotPushDeps): SnapshotPusher {
  const sleep = deps.sleep ?? realSleep;
  let last: LastPush | undefined;
  let running = false;
  let pending = false;
  let lastAttemptAt: number | undefined;
  let backoffUntil = 0;
  let lastLogged: { signature: string; at: number } | undefined;

  function logFailure(detail: Record<string, unknown>): void {
    const signature = JSON.stringify(detail);
    const nowMs = deps.now().getTime();
    if (lastLogged !== undefined && lastLogged.signature === signature && nowMs - lastLogged.at < REPEAT_LOG_MS) return;
    lastLogged = { signature, at: nowMs };
    try {
      appendEvent(deps.db, deps.redactor, { actor: OFFICE_ACTOR, kind: 'error', payload: { stage: ERROR_STAGE, ...detail } });
    } catch {
      // The log itself failed; there is nowhere further to report it.
    }
  }

  /** The serialised snapshot, or undefined after logging why it must not be sent. */
  function checkedBody(snapshot: OfficeSnapshot): string | undefined {
    const problems = validateOfficeSnapshot(snapshot);
    if (problems.length > 0) {
      logFailure({ step: 'validate', problems: problems.length });
      return undefined;
    }
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body, 'utf8') > MAX_SNAPSHOT_BYTES) {
      logFailure({ step: 'validate', problems: 1, reason: 'too_large' });
      return undefined;
    }
    return body;
  }

  async function readSecret(): Promise<string | undefined> {
    try {
      const secret = await deps.getSecret(CMS_SECRET_NAME);
      deps.redactor.register(secret);
      return secret;
    } catch {
      logFailure({ step: 'secret' });
      return undefined;
    }
  }

  function buildSnapshot(): OfficeSnapshot | undefined {
    try {
      return deps.snapshot();
    } catch {
      logFailure({ step: 'build' });
      return undefined;
    }
  }

  async function send(body: string, key: string, secret: string): Promise<AttemptResult> {
    let status: number;
    try {
      status = await putSnapshot(deps, body, secret);
    } catch {
      // The cause text could name a host, so only the step is logged.
      logFailure({ step: 'put' });
      return 'backoff';
    }
    if (status === HTTP_OK) {
      last = { key, at: deps.now().getTime() };
      return 'sent';
    }
    logFailure({ step: 'put', status });
    return BACKOFF_STATUSES.includes(status) ? 'backoff' : 'failed';
  }

  async function attempt(): Promise<AttemptResult> {
    const snapshot = buildSnapshot();
    if (snapshot === undefined) return 'failed';
    const body = checkedBody(snapshot);
    if (body === undefined) return 'failed';
    const key = dedupeKeyOf(snapshot);
    if (last !== undefined && last.key === key && deps.now().getTime() - last.at < DEDUPE_WINDOW_MS) return 'skipped';
    const secret = await readSecret();
    if (secret === undefined) return 'failed';
    return send(body, key, secret);
  }

  /** Waits out the minimum gap and any back-off, so PUTs stay under the site's rate limit. */
  async function waitForTurn(): Promise<void> {
    const nowMs = deps.now().getTime();
    const gapEnd = lastAttemptAt === undefined ? 0 : lastAttemptAt + MIN_GAP_MS;
    const waitMs = Math.max(gapEnd, backoffUntil) - nowMs;
    if (waitMs > 0) await sleep(waitMs);
  }

  async function runOnce(): Promise<void> {
    await waitForTurn();
    // Read after the wait, so the trailing push shows the state at send time.
    pending = false;
    lastAttemptAt = deps.now().getTime();
    try {
      const result = await attempt();
      if (result === 'backoff') backoffUntil = deps.now().getTime() + BACKOFF_MS;
    } catch {
      logFailure({ step: 'put' });
    }
  }

  return async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = true;
    try {
      while (pending) await runOnce();
    } finally {
      running = false;
    }
  };
}

/**
 * A job runner that pushes the snapshot after `runner` finishes (not waiting for the push), returning
 * the runner's own result. A runner that throws is not followed by a push.
 */
export function pushAfterJob(runner: JobRunner, push: SnapshotPusher): JobRunner {
  return async (job, fireAt) => {
    const status = await runner(job, fireAt);
    void push();
    return status;
  };
}
