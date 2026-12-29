import type { DatabaseSync } from 'node:sqlite';
import { listNewestOwnCommits } from '../clients/github-commits.js';
import type { RepoSlug } from '../clients/github-pulls.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const METRIC = 'bullpen_supervisor_touch_pct';
const WATCHED_PATH = 'src/coordinator/supervisor.ts';
const BACKFILL_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const PERCENT = 100;

export interface SupervisorShareRow {
  metric: typeof METRIC;
  day: string;
  sampled_at: string;
  value: number;
  detail: { commits: number; touches: number; head: string; newest_read: number };
}

export interface SupervisorShareDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  fetch: typeof fetch;
  slug: RepoSlug;
  token: () => Promise<string>;
  post: (rows: SupervisorShareRow[]) => Promise<void>;
}

async function shareOn(deps: SupervisorShareDeps, token: string, dayStart: number): Promise<SupervisorShareRow | undefined> {
  const until = new Date(dayStart + MS_PER_DAY).toISOString();
  const { own: commits, newest } = await listNewestOwnCommits(deps.fetch, { slug: deps.slug, token, until });
  const [head] = commits;
  if (head === undefined) return undefined;
  const touching = new Set((await listNewestOwnCommits(deps.fetch, { slug: deps.slug, token, until, path: WATCHED_PATH })).own);
  const touches = commits.filter((sha) => touching.has(sha)).length;
  return {
    metric: METRIC,
    day: new Date(dayStart).toISOString().slice(0, 'YYYY-MM-DD'.length),
    sampled_at: new Date(dayStart + MS_PER_DAY - 1_000).toISOString(),
    value: Math.round((PERCENT * touches) / commits.length),
    detail: { commits: commits.length, touches, head, newest_read: newest },
  };
}

async function sharesBetween(deps: SupervisorShareDeps, token: string, from: number, to: number): Promise<SupervisorShareRow[]> {
  const rows: SupervisorShareRow[] = [];
  for (let day = from; day < to; day += MS_PER_DAY) {
    const row = await shareOn(deps, token, day);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

export function createSupervisorShareReporter(deps: SupervisorShareDeps): () => Promise<void> {
  let reported: number | undefined;
  return async () => {
    const today = Math.floor(deps.now().getTime() / MS_PER_DAY) * MS_PER_DAY;
    if (reported === today) return;
    try {
      const token = await deps.token();
      deps.redactor.register(token);
      const oldest = reported === undefined ? today - BACKFILL_DAYS * MS_PER_DAY : reported;
      const rows = await sharesBetween(deps, token, oldest, today);
      if (rows.length > 0) await deps.post(rows);
      reported = today;
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', payload: { stage: 'supervisor_share_report', message: errorMessage(error) } });
    }
  };
}
