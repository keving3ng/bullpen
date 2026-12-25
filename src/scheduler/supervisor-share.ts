import type { DatabaseSync } from 'node:sqlite';
import { slugText } from '../clients/github-pulls.js';
import type { RepoSlug } from '../clients/github-pulls.js';
import { errorMessage, isRecord } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const METRIC = 'bullpen_supervisor_touch_pct';
const WATCHED_PATH = 'src/coordinator/supervisor.ts';
const GITHUB_API = 'https://api.github.com';
const TIMEOUT_MS = 15_000;
const BACKFILL_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const PERCENT = 100;

export interface SupervisorShareRow {
  metric: typeof METRIC;
  day: string;
  value: number;
  detail: { commits: number; touches: number; head: string };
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

function ownCommits(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('GitHub commit list is not a list');
  return raw.flatMap((commit) => (isRecord(commit) && typeof commit['sha'] === 'string' && Array.isArray(commit['parents']) && commit['parents'].length < 2
    ? [commit['sha']] : []));
}

async function commitsUntil(deps: SupervisorShareDeps, token: string, until: string, path?: string): Promise<string[]> {
  const query = new URLSearchParams({ sha: 'main', until, per_page: '100', ...(path === undefined ? {} : { path }) });
  const response = await deps.fetch(`${GITHUB_API}/repos/${slugText(deps.slug)}/commits?${query.toString()}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'bullpen-okr' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub commit list failed with ${response.status}`);
  return ownCommits(await response.json());
}

async function shareOn(deps: SupervisorShareDeps, token: string, dayStart: number): Promise<SupervisorShareRow | undefined> {
  const until = new Date(dayStart + MS_PER_DAY).toISOString();
  const commits = await commitsUntil(deps, token, until);
  const [head] = commits;
  if (head === undefined) return undefined;
  const touching = new Set(await commitsUntil(deps, token, until, WATCHED_PATH));
  const touches = commits.filter((sha) => touching.has(sha)).length;
  return {
    metric: METRIC,
    day: new Date(dayStart).toISOString().slice(0, 'YYYY-MM-DD'.length),
    value: Math.round((PERCENT * touches) / commits.length),
    detail: { commits: commits.length, touches, head },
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
