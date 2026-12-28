import { postWorldDetails } from '../clients/output-world.js';
import type { DetailsReply } from '../clients/output-world.js';
import { CMS_SECRET_NAME } from '../blog/publish.js';
import type { HistoryFeed } from '../history/feed.js';
import { appendEvent } from '../store/events.js';
import { buildWorldDetails, WORLD_DETAILS_VERSION } from './world-details.js';
import type { WorldDetail, WorldDetailsDeps } from './world-details.js';

export const WORLD_DETAILS_BATCH = 100;
export const WORLD_DETAILS_RETRY_MS = 60 * 60_000;
const ACTOR = 'office';
const STAGE = 'world_details';

export interface WorldDetailsPushDeps extends WorldDetailsDeps {
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  history: () => Promise<HistoryFeed | undefined>;
}

export function createWorldDetailsPusher(deps: WorldDetailsPushDeps): () => Promise<void> {
  const accepted = new Map<string, string>();
  let running = false;
  let retryAt = 0;
  let reported: string | undefined;

  function waitBeforeRetry(): void {
    retryAt = deps.now().getTime() + WORLD_DETAILS_RETRY_MS;
  }

  function failed(detail: { step: 'secret' | 'post' | 'build'; status?: number }): void {
    waitBeforeRetry();
    const signature = JSON.stringify(detail);
    if (signature === reported) return;
    reported = signature;
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: STAGE, ...detail } });
  }

  async function readSecret(): Promise<string | undefined> {
    try {
      const secret = await deps.getSecret(CMS_SECRET_NAME);
      deps.redactor.register(secret);
      return secret;
    } catch {
      failed({ step: 'secret' });
      return undefined;
    }
  }

  async function send(secret: string, batch: WorldDetail[]): Promise<boolean> {
    const body = JSON.stringify({ version: WORLD_DETAILS_VERSION, generated_at: deps.now().toISOString(), changes: batch });
    let reply: DetailsReply;
    try {
      reply = await postWorldDetails(deps.fetch, deps.baseUrl, secret, body);
    } catch {
      failed({ step: 'post' });
      return false;
    }
    if (reply.outcome === 'no_route') waitBeforeRetry();
    if (reply.outcome === 'refused') failed({ step: 'post', status: reply.status });
    if (reply.outcome !== 'accepted') return false;
    reported = undefined;
    for (const detail of batch) accepted.set(detail.ref, JSON.stringify(detail));
    return true;
  }

  async function attempt(): Promise<void> {
    const history = await deps.history();
    if (history === undefined) return;
    const pending = buildWorldDetails(history, deps).filter((detail) => accepted.get(detail.ref) !== JSON.stringify(detail));
    if (pending.length === 0) return;
    const secret = await readSecret();
    if (secret === undefined) return;
    for (let from = 0; from < pending.length; from += WORLD_DETAILS_BATCH) {
      if (!await send(secret, pending.slice(from, from + WORLD_DETAILS_BATCH))) return;
    }
  }

  return async () => {
    if (running || deps.now().getTime() < retryAt) return;
    running = true;
    try {
      await attempt();
    } catch {
      failed({ step: 'build' });
    } finally {
      running = false;
    }
  };
}
