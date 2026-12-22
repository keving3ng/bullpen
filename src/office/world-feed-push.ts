import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { HistoryFeed } from '../history/feed.js';
import { postWorldFeed } from '../clients/output-world.js';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import { sleepUnlessAborted } from '../async.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { buildWorldFeed, worldFeedKey } from './world-feed.js';
import type { WorldFeedDeps } from './world-feed.js';

/**
 * BULLPEN-121: sends the whole shipped-change history to kgeng.dev (POST <origin>/api/cms/output-world, the same
 * bearer secret as the office snapshot). Each attempt builds the feed from the latest history, so a retry always
 * catches up with everything shipped so far.
 * BULLPEN-260: what was last accepted, the failure streak and the next retry are kept in `world_feed_state`, so a
 * restart neither re-sends an unchanged feed nor forgets a pending one. Nothing is sent while the changes equal the
 * last accepted feed. A failure backs off (1 min, doubling up to 1 h) and schedules its own retry, so recovery never
 * waits for a ticket run or a heartbeat; triggers during the back-off return at once. The `error` event (a step and a
 * status code, never the secret or a response body) is logged once per outage and again only when the failure
 * changes; recovery is one `health` event. From the third failure in a row the outage is reported to Leon through
 * the heartbeat's failing checks (worldFeedOutages), which wakes him once per outage. It never throws.
 */

const HTTP_OK = 200;
const WORLD_ACTOR = 'office';
const ERROR_STAGE = 'world_feed';
const STATE_ROW_ID = 1;
const FIRST_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** Failures in a row that make an outage worth Leon's attention (the heartbeat's failing-check threshold). */
const OUTAGE_FAILURES = 3;
/** The heartbeat's failing-check name for a world feed outage. */
export const WORLD_FEED_CHECK = 'publish:world_feed';

export interface WorldFeedPushDeps extends WorldFeedDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** Origin of kgeng.dev (BULLPEN_BLOG_PUBLISH_URL). */
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  /** BULLPEN-96: the shipped history the scoreboard reads; undefined while it cannot be built. */
  history: () => Promise<HistoryFeed | undefined>;
  /** Calls `retry` after `ms` (an unref'd timer in the app; tests drive their own). */
  schedule?: (retry: () => Promise<void>, ms: number) => void;
  /** Stops scheduled retries (the app's shutdown). */
  signal?: AbortSignal;
}

/** Sends the feed when it changed and no back-off is due; resolves when done. Never rejects. */
export type WorldFeedPusher = () => Promise<void>;

interface PushState {
  sentHash: string | undefined;
  failures: number;
  failingSince: string | undefined;
  retryAt: number | undefined;
}

function readState(db: DatabaseSync): PushState {
  const row = db.prepare('SELECT sent_hash, failures, failing_since, retry_at FROM world_feed_state WHERE id = ?').get(STATE_ROW_ID);
  const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
  const retryAt = text(row?.['retry_at']);
  return {
    sentHash: text(row?.['sent_hash']),
    failures: Number(row?.['failures'] ?? 0),
    failingSince: text(row?.['failing_since']),
    retryAt: retryAt === undefined ? undefined : Date.parse(retryAt),
  };
}

function writeState(db: DatabaseSync, state: PushState): void {
  db.prepare(
    'INSERT INTO world_feed_state (id, sent_hash, failures, failing_since, retry_at) VALUES (?, ?, ?, ?, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET sent_hash = excluded.sent_hash, failures = excluded.failures, failing_since = excluded.failing_since, retry_at = excluded.retry_at',
  ).run(STATE_ROW_ID, state.sentHash ?? null, state.failures, state.failingSince ?? null, state.retryAt === undefined ? null : new Date(state.retryAt).toISOString());
}

/** The heartbeat's failing check while the world feed has failed OUTAGE_FAILURES times in a row, else none. */
export function worldFeedOutages(db: DatabaseSync): string[] {
  return readState(db).failures >= OUTAGE_FAILURES ? [WORLD_FEED_CHECK] : [];
}

/** Retries after `ms` on a timer that never keeps the process alive; none once `signal` aborts (shutdown). */
function scheduleUntil(signal: AbortSignal): (retry: () => Promise<void>, ms: number) => void {
  return (retry, ms) => {
    void sleepUnlessAborted(ms, signal).then(() => (signal.aborted ? undefined : retry()));
  };
}

export function createWorldFeedPusher(deps: WorldFeedPushDeps): WorldFeedPusher {
  const schedule = deps.schedule ?? scheduleUntil(deps.signal ?? new AbortController().signal);
  let running = false;
  let pending = false;
  /** The retry time a timer is already set for, so repeated triggers set no second one. */
  let timerAt: number | undefined;
  let lastSignature: string | undefined;

  function log(kind: 'error' | 'health', payload: Record<string, unknown>): void {
    try {
      appendEvent(deps.db, deps.redactor, { actor: WORLD_ACTOR, kind, payload: { stage: ERROR_STAGE, ...payload } });
    } catch {
      // The log itself failed; there is nowhere further to report it.
    }
  }

  function scheduleRetry(at: number): void {
    if (timerAt === at) return;
    timerAt = at;
    schedule(() => {
      if (timerAt === at) timerAt = undefined;
      return push();
    }, Math.max(0, at - deps.now().getTime()));
  }

  function failed(state: PushState, detail: Record<string, unknown>): void {
    const nowMs = deps.now().getTime();
    const failures = state.failures + 1;
    const retryAt = nowMs + Math.min(FIRST_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
    writeState(deps.db, { ...state, failures, failingSince: state.failingSince ?? new Date(nowMs).toISOString(), retryAt });
    const signature = JSON.stringify(detail);
    // Once per outage, and again only when the failure changes (another status, another step).
    if (state.failures === 0 || signature !== lastSignature) log('error', detail);
    lastSignature = signature;
    scheduleRetry(retryAt);
  }

  function succeeded(state: PushState, sentHash: string): void {
    writeState(deps.db, { sentHash, failures: 0, failingSince: undefined, retryAt: undefined });
    lastSignature = undefined;
    if (state.failures > 0) log('health', { recovered: true, failures: state.failures, since: state.failingSince });
  }

  async function readSecret(): Promise<string | undefined> {
    try {
      const secret = await deps.getSecret(CMS_SECRET_NAME);
      deps.redactor.register(secret);
      return secret;
    } catch {
      return undefined;
    }
  }

  async function attempt(): Promise<void> {
    const state = readState(deps.db);
    if (state.retryAt !== undefined && deps.now().getTime() < state.retryAt) {
      // Backing off: the timer (set again after a restart) retries; this trigger waits for nothing.
      scheduleRetry(state.retryAt);
      return;
    }
    // No history means nothing reliable to send; an empty feed would wipe the city.
    const history = await deps.history();
    if (history === undefined) return;
    const feed = buildWorldFeed(history, deps);
    const hash = createHash('sha256').update(worldFeedKey(feed)).digest('hex');
    if (hash === state.sentHash) {
      if (state.failures > 0) succeeded(state, hash);
      return;
    }
    const secret = await readSecret();
    if (secret === undefined) {
      failed(state, { step: 'secret' });
      return;
    }
    let status: number;
    try {
      status = await postWorldFeed(deps.fetch, deps.baseUrl, secret, JSON.stringify(feed));
    } catch {
      // The cause text could name a host, so only the step is logged.
      failed(state, { step: 'post' });
      return;
    }
    if (status === HTTP_OK) succeeded(state, hash);
    else failed(state, { step: 'post', status });
  }

  async function safeAttempt(): Promise<void> {
    try {
      await attempt();
    } catch {
      log('error', { step: 'build' });
    }
  }

  async function push(): Promise<void> {
    if (running) {
      // A trigger during a push gets one trailing attempt, so the newest history is not left waiting.
      pending = true;
      return;
    }
    running = true;
    pending = true;
    try {
      while (pending) {
        pending = false;
        await safeAttempt();
      }
    } finally {
      running = false;
    }
  }

  return push;
}
