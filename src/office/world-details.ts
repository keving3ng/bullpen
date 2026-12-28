import type { DatabaseSync } from 'node:sqlite';
import type { HistoryFeed } from '../history/feed.js';
import { UNKNOWN } from '../history/shipped.js';
import type { Subject } from '../history/subjects.js';
import type { Redactor } from '../store/redact.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { placedChanges } from './world-feed.js';
import type { WorldFeedChange, WorldFeedDeps } from './world-feed.js';

export const WORLD_DETAILS_VERSION = 1;

export interface WorldDetail {
  ref: string;
  tile: WorldFeedChange & { n: number };
  project: string;
  title: string | null;
  why: string | null;
  who: string | null;
  usage: { claude_cost_usd: number | null };
}

export interface WorldDetailsDeps extends WorldFeedDeps {
  db: DatabaseSync;
  redactor: Redactor;
  subjects: () => ReadonlyMap<string, Subject>;
}

export function buildWorldDetails(history: HistoryFeed, deps: WorldDetailsDeps): WorldDetail[] {
  const subjects = deps.subjects();
  const taken = new Map<string, number>();
  const redacted = (text: string | null | undefined): string | null => (text === null || text === undefined ? null : deps.redactor.redact(text));
  return placedChanges(history, deps).map(({ change, tile }) => {
    const slot = JSON.stringify([tile.project, tile.day]);
    const n = taken.get(slot) ?? 0;
    taken.set(slot, n + 1);
    const subject = subjects.get(change.ticket);
    return {
      ref: change.ticket,
      tile: { ...tile, n },
      project: change.project,
      title: redacted(subject?.title),
      why: redacted(ticketSummary(deps.db, change.ticket)?.why),
      who: redacted(subject?.built_by),
      usage: { claude_cost_usd: change.claude_cost_usd === UNKNOWN ? null : change.claude_cost_usd },
    };
  });
}
