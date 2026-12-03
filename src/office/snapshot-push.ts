import type { DatabaseSync } from 'node:sqlite';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { validateOfficeSnapshot } from './snapshot-schema.js';
import type { OfficeSnapshot } from './snapshot-schema.js';

/**
 * Pushes the office snapshot to kgeng.dev: PUT <origin>/api/cms/bullpen-snapshot with the CMS bearer
 * secret. The body is validated locally first and an invalid one is never sent. A body identical to the
 * last accepted one (ignoring the times that merely say "now") is skipped for 25 minutes, so the site
 * still hears from Bullpen well inside its 90-minute staleness window. A failed push logs one `error`
 * event (a step name and a status code, nothing else), never throws and never notifies Kevin.
 */

const SNAPSHOT_PATH = '/api/cms/bullpen-snapshot';
const PUSH_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const DEDUPE_WINDOW_MS = 25 * 60 * 1000;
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
}

/** Pushes one snapshot. Never rejects. */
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

function logFailure(deps: SnapshotPushDeps, detail: Record<string, unknown>): void {
  try {
    appendEvent(deps.db, deps.redactor, { actor: OFFICE_ACTOR, kind: 'error', payload: { stage: ERROR_STAGE, ...detail } });
  } catch {
    // The log itself failed; there is nowhere further to report it.
  }
}

async function putSnapshot(deps: SnapshotPushDeps, body: string, secret: string): Promise<number> {
  const response = await deps.fetch(`${deps.baseUrl}${SNAPSHOT_PATH}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  return response.status;
}

/** The serialised snapshot, or undefined after logging why it must not be sent. */
function checkedBody(deps: SnapshotPushDeps, snapshot: OfficeSnapshot): string | undefined {
  const problems = validateOfficeSnapshot(snapshot);
  if (problems.length > 0) {
    logFailure(deps, { step: 'validate', problems: problems.length });
    return undefined;
  }
  return JSON.stringify(snapshot);
}

async function readSecret(deps: SnapshotPushDeps): Promise<string | undefined> {
  try {
    const secret = await deps.getSecret(CMS_SECRET_NAME);
    deps.redactor.register(secret);
    return secret;
  } catch {
    logFailure(deps, { step: 'secret' });
    return undefined;
  }
}

export function createSnapshotPusher(deps: SnapshotPushDeps): SnapshotPusher {
  let last: LastPush | undefined;
  let inFlight = false;

  async function attempt(): Promise<void> {
    const snapshot = deps.snapshot();
    const body = checkedBody(deps, snapshot);
    if (body === undefined) return;
    const key = dedupeKeyOf(snapshot);
    const nowMs = deps.now().getTime();
    if (last !== undefined && last.key === key && nowMs - last.at < DEDUPE_WINDOW_MS) return;
    const secret = await readSecret(deps);
    if (secret === undefined) return;
    const status = await putSnapshot(deps, body, secret);
    if (status !== HTTP_OK) {
      logFailure(deps, { step: 'put', status });
      return;
    }
    last = { key, at: nowMs };
  }

  return async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await attempt();
    } catch {
      // Network failure or timeout: the cause text could name a host, so only the step is logged.
      logFailure(deps, { step: 'put' });
    } finally {
      inFlight = false;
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
