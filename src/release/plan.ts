/**
 * BULLPEN-163: the pure decisions of the release job (src/release/job.ts): which tickets an unreleased range carries,
 * which of them names the self-deploy (Keg's provenance), its title, and whether Keg would refuse a self-deploy now.
 */
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { ticketsNamedBy } from '../selfdeploy/scope-check.js';

/** Bullpen's own ticket prefix: only these tickets ship in a Bullpen release. */
export const RELEASE_TICKET_PREFIX = 'BULLPEN';
/** Keg's title limit as `npm run self-deploy` applies it (run.ts MAX_TITLE_CHARS). */
const MAX_TITLE_CHARS = 120;
const TITLE_START = 'Ship ';
const NUMBER_SEPARATOR = '/';
const TITLE_MORE = ' +more';

/** Keg's terminal self-deploy states (contract §3); anything else is still in flight. */
const TERMINAL_STATES: readonly string[] = ['succeeded', 'rejected', 'rolled_back', 'failed', 'superseded'];
/** States in which a self-deploy reached `deploying` (Keg counts those against the routine budget). */
const DEPLOYED_STATES: readonly string[] = ['deploying', 'watching', 'succeeded', 'rolled_back'];
/** Keg's limits (SELF-DEPLOY.md §3): 20 requests and 6 untapped deploys per rolling 24 h. */
export const MAX_REQUESTS_PER_DAY = 20;
export const MAX_ROUTINE_DEPLOYS_PER_DAY = 6;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The tickets of Bullpen's prefix that commit subjects name, oldest first (subjects are given oldest first). */
export function releaseTickets(subjectsOldestFirst: readonly string[]): string[] {
  const named = subjectsOldestFirst.flatMap((subject) => ticketsNamedBy(subject, RELEASE_TICKET_PREFIX));
  return [...new Set(named)];
}

/** A `git revert` subject (`Revert "BULLPEN-9: ..."`): it names a ticket whose change it takes back. */
const REVERT_SUBJECT = /^Revert "/;

/**
 * BULLPEN-163: the tickets the release does not deliver: they still ship (the scope check must accept them), but the
 * job never closes them. BULLPEN-201: a ticket whose newest commit in the range is a revert, so a ticket named only by
 * reverts, and a ticket the release job held (its change reverted after a reviewer block) until a later commit re-lands it.
 */
export function revertedTickets(subjectsOldestFirst: readonly string[]): string[] {
  const last = new Map<string, boolean>();
  for (const subject of subjectsOldestFirst) {
    for (const id of releaseTickets([subject])) last.set(id, REVERT_SUBJECT.test(subject));
  }
  return [...last].filter(([, reverted]) => reverted).map(([id]) => id);
}

/** Keg's verdicts on a change (contract §3): final for that commit. Its `failed` (frozen, build or Keg error) is not. */
export const KEG_VERDICT_STATES: readonly string[] = ['rejected', 'rolled_back', 'superseded'];

/**
 * Keg's verdict (or success) on this commit under any ticket, if any: decided for good, so it is never resubmitted.
 * A commit Kevin rejected, or Keg rolled back or superseded, stays decided whichever ticket names the next try.
 */
export function decidedByKeg(rows: readonly KegSelfDeployRow[], head: string): KegSelfDeployRow | undefined {
  return rows.find((row) => row.commitSha === head && (KEG_VERDICT_STATES.includes(row.state) || row.state === 'succeeded'));
}

/** The first ticket (oldest first) that `qualifies`, or undefined. Stops at the first that does. */
export async function chooseAnchor(tickets: readonly string[], qualifies: (id: string) => Promise<boolean>): Promise<string | undefined> {
  for (const id of tickets) {
    if (await qualifies(id)) return id;
  }
  return undefined;
}

/**
 * The self-deploy title naming every ticket compactly, e.g. `Ship BULLPEN-94/95/127`, within Keg's 120 characters.
 * Should the list not fit, it ends with ` +more`; the acceptance text sent to the reviewer still lists them all.
 */
export function releaseTitle(tickets: readonly string[]): string {
  const numbers = tickets.map((id) => id.slice(RELEASE_TICKET_PREFIX.length + 1));
  const head = `${TITLE_START}${RELEASE_TICKET_PREFIX}-`;
  let title = `${head}${numbers.join(NUMBER_SEPARATOR)}`;
  while (title.length > MAX_TITLE_CHARS && numbers.length > 1) {
    numbers.pop();
    title = `${head}${numbers.join(NUMBER_SEPARATOR)}${TITLE_MORE}`;
  }
  return title;
}

/** Whether Keg would accept a self-deploy now, from its own list: in flight, rate limited (with when it frees up), or ok. */
export type KegReadiness = { kind: 'ok' } | { kind: 'in_flight'; id: string } | { kind: 'rate_limited'; retryAtMs: number };

/** The time the oldest of the newest `limit` entries leaves the rolling window. */
function windowFreesAt(createdAtNewestFirst: readonly number[], limit: number): number | undefined {
  if (createdAtNewestFirst.length < limit) return undefined;
  const oldestCounted = createdAtNewestFirst[limit - 1];
  return oldestCounted === undefined ? undefined : oldestCounted + DAY_MS;
}

/**
 * Keg's in-flight and rate-limit refusals predicted from its self-deploy list (newest first), so the job does not run
 * the tests and the reviewer for a request Keg would refuse. Keg's own answer still decides (exit 4 in the CLI).
 */
export function kegReadiness(rows: readonly KegSelfDeployRow[], nowMs: number): KegReadiness {
  const inFlight = rows.find((row) => !TERMINAL_STATES.includes(row.state));
  if (inFlight !== undefined) return { kind: 'in_flight', id: inFlight.id };
  const recent = rows.filter((row) => row.createdAtMs > nowMs - DAY_MS).map((row) => row);
  const requestsFree = windowFreesAt(
    recent.map((row) => row.createdAtMs),
    MAX_REQUESTS_PER_DAY,
  );
  const routine = recent.filter((row) => !row.approved && DEPLOYED_STATES.includes(row.state));
  const routineFree = windowFreesAt(
    routine.map((row) => row.createdAtMs),
    MAX_ROUTINE_DEPLOYS_PER_DAY,
  );
  const retryAtMs = Math.max(requestsFree ?? 0, routineFree ?? 0);
  return retryAtMs > nowMs ? { kind: 'rate_limited', retryAtMs } : { kind: 'ok' };
}
