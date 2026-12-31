import type { DatabaseSync } from 'node:sqlite';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { MAX_SNAPSHOT_BYTES, validateOfficeSnapshot } from './snapshot-schema.js';
import type { OfficeSnapshot } from './snapshot-schema.js';
import { sleep as defaultSleep } from '../async.js';

const SNAPSHOT_PATH = '/api/cms/bullpen-snapshot';
const PUSH_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const DEDUPE_WINDOW_MS = 25 * 60 * 1000;
const MIN_GAP_MS = 5_000;
const BACKOFF_MS = 60_000;
const REPEAT_LOG_MS = 60 * 60 * 1000;
const BACKOFF_STATUSES = [429, 503];
const OFFICE_ACTOR = 'office';
const ERROR_STAGE = 'office_snapshot';

export interface SnapshotPushDeps {
  db: DatabaseSync;
  redactor: Redactor;
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  now: () => Date;
  snapshot: () => OfficeSnapshot | undefined | Promise<OfficeSnapshot | undefined>;
  sleep?: (ms: number) => Promise<void>;
}

export type SnapshotPusher = () => Promise<void>;

interface LastPush {
  key: string;
  at: number;
}

export function dedupeKeyOf(snapshot: OfficeSnapshot): string {
  const agents = snapshot.agents.map((agent) => (agent.since === snapshot.generated_at ? { ...agent, since: '' } : agent));
  return JSON.stringify({ ...snapshot, generated_at: '', agents });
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
  } catch {}
  return status;
}

type AttemptResult = 'sent' | 'skipped' | 'failed' | 'backoff';

export function createSnapshotPusher(deps: SnapshotPushDeps): SnapshotPusher {
  const sleep = deps.sleep ?? defaultSleep;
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
    } catch {}
  }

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

  async function buildSnapshot(): Promise<OfficeSnapshot | 'skipped' | 'failed'> {
    try {
      return (await deps.snapshot()) ?? 'skipped';
    } catch {
      logFailure({ step: 'build' });
      return 'failed';
    }
  }

  async function send(body: string, key: string, secret: string): Promise<AttemptResult> {
    let status: number;
    try {
      status = await putSnapshot(deps, body, secret);
    } catch {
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
    const snapshot = await buildSnapshot();
    if (typeof snapshot === 'string') return snapshot;
    const body = checkedBody(snapshot);
    if (body === undefined) return 'failed';
    const key = dedupeKeyOf(snapshot);
    if (last !== undefined && last.key === key && deps.now().getTime() - last.at < DEDUPE_WINDOW_MS) return 'skipped';
    const secret = await readSecret();
    if (secret === undefined) return 'failed';
    return send(body, key, secret);
  }

  async function waitForTurn(): Promise<void> {
    const nowMs = deps.now().getTime();
    const gapEnd = lastAttemptAt === undefined ? 0 : lastAttemptAt + MIN_GAP_MS;
    const waitMs = Math.max(gapEnd, backoffUntil) - nowMs;
    if (waitMs > 0) await sleep(waitMs);
  }

  async function runOnce(): Promise<void> {
    await waitForTurn();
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

export function pushAfterJob(runner: JobRunner, push: SnapshotPusher): JobRunner {
  return async (job, fireAt) => {
    const status = await runner(job, fireAt);
    void push();
    return status;
  };
}
