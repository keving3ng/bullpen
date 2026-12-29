import type { DatabaseSync } from 'node:sqlite';
import { waitingDeploys } from './coordinator/deploy-retry.js';
import { listPrWatches } from './coordinator/pr-watch.js';
import { namedList } from './messaging/plain-words.js';
import { putOffSince } from './release/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEW_LOOKBACK_MS = 7 * DAY_MS;
const RETRYING_REVIEW_STATUSES: readonly string[] = ['deferred', 'late'];
const CLOSED_STATUSES: readonly string[] = ['done', 'cancelled'];

type StuckKind = 'pull_request' | 'release' | 'review' | 'deploy' | 'folder';

export interface StuckItem {
  kind: StuckKind;
  since: string;
  ticket?: string;
}

export interface StuckWork {
  items: StuckItem[];
  failures: Array<{ source: string; error: unknown }>;
}

export interface StuckWorkDeps {
  db: DatabaseSync;
  leftoverWorkDirs: () => Array<{ ticket: string; workDir: string }>;
  folderTime: (path: string) => number | undefined;
  ticketStatus: (id: string) => Promise<string>;
}

interface Words {
  one: string;
  many: string;
  source: string;
}

const WORDS: Record<StuckKind, Words> = {
  pull_request: { one: 'pull request not merged', many: 'pull requests not merged', source: 'pull requests waiting to merge' },
  release: { one: 'update of Bullpen itself put off', many: 'updates of Bullpen itself put off', source: 'put-off updates of Bullpen itself' },
  review: { one: 'weekly review put off', many: 'weekly reviews put off', source: 'put-off weekly reviews' },
  deploy: { one: 'deploy waiting for its retry', many: 'deploys waiting for their retry', source: 'deploys waiting for a retry' },
  folder: { one: 'work folder kept because its work could not be saved', many: 'work folders kept because their work could not be saved', source: 'kept work folders' },
};
const KINDS = Object.keys(WORDS) as StuckKind[];

type Reader = (deps: StuckWorkDeps, now: Date) => StuckItem[] | Promise<StuckItem[]>;

function putOffReviews({ db }: StuckWorkDeps, now: Date): StuckItem[] {
  const since = new Date(now.getTime() - REVIEW_LOOKBACK_MS).toISOString();
  const rows = db.prepare(`SELECT json_extract(payload, '$.week') AS week, json_extract(payload, '$.status') AS status, MAX(id) FROM events
    WHERE kind IN ('audit', 'report') AND ts >= ? GROUP BY kind, json_extract(payload, '$.report'), json_extract(payload, '$.week')`).all(since);
  return rows.filter((row) => RETRYING_REVIEW_STATUSES.includes(String(row['status']))).map((row) => ({ kind: 'review', since: String(row['week']) }));
}

async function openDeploys({ db, ticketStatus }: StuckWorkDeps, now: Date): Promise<StuckItem[]> {
  const old = waitingDeploys(db, now).filter(({ since }) => isOverADay(since, now));
  const statuses = await Promise.all(old.map(({ ticket }) => ticketStatus(ticket)));
  return old.filter((_, index) => !CLOSED_STATUSES.includes(statuses[index] ?? '')).map((deploy) => ({ kind: 'deploy', ...deploy }));
}

function keptFolders({ leftoverWorkDirs, folderTime }: StuckWorkDeps): StuckItem[] {
  return leftoverWorkDirs().flatMap(({ ticket, workDir }) => {
    const time = folderTime(workDir);
    return time === undefined ? [] : [{ kind: 'folder' as const, ticket, since: new Date(time).toISOString() }];
  });
}

const READERS: Record<StuckKind, Reader> = {
  pull_request: ({ db }) => listPrWatches(db).map(({ ticket, since }) => ({ kind: 'pull_request', ticket, since })),
  release: ({ db }) => {
    const since = putOffSince(db);
    return since === undefined ? [] : [{ kind: 'release', since }];
  },
  review: putOffReviews,
  deploy: openDeploys,
  folder: keptFolders,
};

function isOverADay(since: string, now: Date): boolean {
  return now.getTime() - Date.parse(since) > DAY_MS;
}

export async function readStuckWork(deps: StuckWorkDeps, now: Date): Promise<StuckWork> {
  const work: StuckWork = { items: [], failures: [] };
  for (const kind of KINDS) {
    try {
      const items = await READERS[kind](deps, now);
      work.items.push(...items.filter(({ since }) => isOverADay(since, now)));
    } catch (error) {
      work.failures.push({ source: WORDS[kind].source, error });
    }
  }
  return work;
}

interface StuckGroup {
  text: string;
  days: number;
  tickets: string[];
}

function groupsOf(items: readonly StuckItem[], now: Date): StuckGroup[] {
  return KINDS.flatMap((kind) => {
    const members = items.filter((item) => item.kind === kind);
    if (members.length === 0) return [];
    const oldest = Math.min(...members.map(({ since }) => Date.parse(since)));
    return [{
      text: `${members.length} ${members.length === 1 ? WORDS[kind].one : WORDS[kind].many}`,
      days: Math.floor((now.getTime() - oldest) / DAY_MS),
      tickets: members.flatMap(({ ticket }) => (ticket === undefined ? [] : [ticket])),
    }];
  });
}

function oldestText(days: number): string {
  return `oldest ${days} ${days === 1 ? 'day' : 'days'}`;
}

export function stuckSummary(items: readonly StuckItem[], now: Date): string | undefined {
  const groups = groupsOf(items, now);
  if (groups.length === 0) return undefined;
  return `Stuck over a day: ${namedList(groups.map(({ text }) => text), 0, groups.length)} (${oldestText(Math.max(...groups.map(({ days }) => days)))}).`;
}

export function stuckDetail(items: readonly StuckItem[], now: Date, titleOf: (ticket: string) => string | undefined): string[] {
  const groups = groupsOf(items, now);
  if (groups.length === 0) return [];
  return ['Stuck over a day:', ...groups.map(({ text, days, tickets }) => {
    const names = tickets.length === 0 ? '' : `: ${namedList(tickets.map((ticket) => titleOf(ticket) ?? ticket))}`;
    return `- ${text}${names}; ${oldestText(days)}.`;
  })];
}
