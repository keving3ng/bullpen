import type { DatabaseSync } from 'node:sqlite';
import type { HistoryFeed } from '../history/feed.js';
import { postWorldFeed } from '../clients/output-world.js';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { buildWorldFeed, worldFeedKey } from './world-feed.js';
import type { WorldFeedDeps } from './world-feed.js';

/**
 * BULLPEN-121: sends the whole shipped-change history to kgeng.dev (POST <origin>/api/cms/output-world, the same
 * bearer secret as the office snapshot). Nothing is sent while the changes equal the last accepted feed. A failure is
 * one `error` event naming a step and a status code (never the secret or a response body), repeated at most hourly;
 * the next trigger tries again. It never throws.
 */

const HTTP_OK = 200;
const REPEAT_LOG_MS = 60 * 60 * 1000;
const WORLD_ACTOR = 'office';
const ERROR_STAGE = 'world_feed';

export interface WorldFeedPushDeps extends WorldFeedDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** Origin of kgeng.dev (BULLPEN_BLOG_PUBLISH_URL). */
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  /** BULLPEN-96: the shipped history the scoreboard reads; undefined while it cannot be built. */
  history: () => Promise<HistoryFeed | undefined>;
}

/** Sends the feed when it changed; resolves when done. Never rejects. */
export type WorldFeedPusher = () => Promise<void>;

export function createWorldFeedPusher(deps: WorldFeedPushDeps): WorldFeedPusher {
  let lastSentKey: string | undefined;
  let running = false;
  let lastLogged: { signature: string; at: number } | undefined;

  function logFailure(detail: Record<string, unknown>): void {
    const signature = JSON.stringify(detail);
    const nowMs = deps.now().getTime();
    if (lastLogged !== undefined && lastLogged.signature === signature && nowMs - lastLogged.at < REPEAT_LOG_MS) return;
    lastLogged = { signature, at: nowMs };
    try {
      appendEvent(deps.db, deps.redactor, { actor: WORLD_ACTOR, kind: 'error', payload: { stage: ERROR_STAGE, ...detail } });
    } catch {
      // The log itself failed; there is nowhere further to report it.
    }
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

  async function send(body: string, key: string): Promise<void> {
    const secret = await readSecret();
    if (secret === undefined) return;
    try {
      const status = await postWorldFeed(deps.fetch, deps.baseUrl, secret, body);
      if (status === HTTP_OK) lastSentKey = key;
      else logFailure({ step: 'post', status });
    } catch {
      // The cause text could name a host, so only the step is logged.
      logFailure({ step: 'post' });
    }
  }

  async function attempt(): Promise<void> {
    // No history means nothing reliable to send; an empty feed would wipe the city.
    const history = await deps.history();
    if (history === undefined) return;
    const feed = buildWorldFeed(history, deps);
    const key = worldFeedKey(feed);
    if (key === lastSentKey) return;
    await send(JSON.stringify(feed), key);
  }

  return async () => {
    if (running) return;
    running = true;
    try {
      await attempt();
    } catch {
      logFailure({ step: 'build' });
    } finally {
      running = false;
    }
  };
}
