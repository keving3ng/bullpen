import type { DatabaseSync } from 'node:sqlite';
import { prBranchFor } from '../config.js';
import type { ChecksView, PullRef, PullView } from '../clients/github-pulls.js';
import { pullUrlOf, slugText } from '../clients/github-pulls.js';
import type { Decision } from './finalize.js';
import { errorMessage } from '../errors.js';

/**
 * PR-mode projects (projects.json `delivery.mode: "pr"`, BULLPEN-61). The coordinator pushes `bullpen/<ticket>`,
 * opens a pull request to main and turns on auto-merge; GitHub's rulesets decide the merge. Bullpen blocks the
 * ticket on the PR (BULLPEN-163; review before) with the PR URL on it, then watches the PR: merged is done, closed unmerged or a failed check
 * is blocked, the same way a failed run is.
 */

/** Row status of a run whose PR is open (Bullpen's runs table; the ticket itself is blocked, see prOpenPatch). */
export const PR_REVIEW_STATUS = 'review';
export const PR_REVIEW_OUTCOME = 'pr_open';
/** Ticket statuses a watched PR's decision may still be written over: blocked on the PR, or legacy review. */
const PR_WAIT_TICKET_STATUSES: readonly string[] = ['blocked', PR_REVIEW_STATUS];
const PR_BLOCKER_CAUSE = 'dependency';
const PR_RESOLUTION = { owner: 'agent', action: 'Bullpen finishes the ticket when the PR merges, or reopens it if the PR closes unmerged or fails checks' };

function prOpenReason(url: string): string {
  return `PR ${url} is open; GitHub merges it`;
}

/**
 * BULLPEN-163: while its PR is open the ticket is blocked on it (cause dependency, owner agent), never in review:
 * Workbench's review is only for Kevin's decisions (BENCH-145). `reason` is Workbench's reason for leaving review.
 */
export function prOpenPatch(url: string): Record<string, unknown> {
  const reason = prOpenReason(url);
  return { status: 'blocked', reason, blocker: { cause: PR_BLOCKER_CAUSE, reason, resolution: PR_RESOLUTION } };
}

/** Whether the ticket still waits on this PR (blocked on it, or in legacy review), so its decision may be written. */
export function waitsOnPull(state: { status: string; blocker?: { cause: string; reason: string } | undefined }, url: string): boolean {
  if (!PR_WAIT_TICKET_STATUSES.includes(state.status)) return false;
  if (state.status === PR_REVIEW_STATUS) return true;
  return state.blocker?.cause === PR_BLOCKER_CAUSE && state.blocker.reason === prOpenReason(url);
}
export const PR_BASE_BRANCH = 'main';

export interface PrExpectation {
  ticketId: string;
  ref: PullRef;
  /** The first check, at the run's end: auto-merge must be on, as the coordinator was told. */
  requireAutoMerge: boolean;
}

export type PrStep =
  | { kind: 'merged'; decision: Extract<Decision, { kind: 'done' }> }
  | { kind: 'failed'; decision: Extract<Decision, { kind: 'blocked' }> }
  | { kind: 'wait' };

function failed(url: string, why: string): PrStep {
  return { kind: 'failed', decision: { kind: 'blocked', reason: `pull request ${url} ${why}` } };
}

/**
 * GitHub's view of the PR, judged: it must be this repo's `bullpen/<ticket>` into main. Merged is done (evidence:
 * the merge commit and the PR URL); closed unmerged or any failed check is blocked; otherwise wait.
 */
export function evaluatePull(pull: PullView, checks: ChecksView | undefined, expected: PrExpectation): PrStep {
  const url = pullUrlOf(expected.ref);
  const repo = slugText(expected.ref.slug).toLowerCase();
  const branch = prBranchFor(expected.ticketId);
  if (pull.headRef !== branch || pull.headRepo?.toLowerCase() !== repo) {
    return failed(url, `is from ${pull.headRepo ?? 'an unknown repository'}:${pull.headRef}, not ${branch} of this repository`);
  }
  if (pull.baseRef !== PR_BASE_BRANCH || pull.baseRepo?.toLowerCase() !== repo) return failed(url, `targets ${pull.baseRef}, not ${PR_BASE_BRANCH}`);
  if (pull.merged) {
    const commit = pull.mergeCommitSha ?? pull.headSha;
    return {
      kind: 'merged',
      decision: {
        kind: 'done',
        result: {
          status: 'done',
          summary: `Pull request ${url} was merged to ${PR_BASE_BRANCH} by GitHub.`,
          evidence: { commit, release_id: commit, url, health: 'pr merged' },
        },
      },
    };
  }
  if (pull.state === 'closed') return failed(url, 'was closed without being merged');
  if (checks !== undefined && checks.failed.length > 0) return failed(url, `failed its checks: ${checks.failed.slice(0, 10).join(', ')}`);
  if (expected.requireAutoMerge && !pull.autoMerge) return failed(url, 'does not have auto-merge turned on (`gh pr merge --auto --squash`)');
  return { kind: 'wait' };
}

// ---- store ----------------------------------------------------------------------------------------------

export interface PrWatchRow {
  run_id: string;
  project: string;
  ticket: string;
  pr_url: string;
  since: string;
  unreachable_since: string | null;
  /** 1 once a check confirmed the PR's branch, base and auto-merge; until then every check requires auto-merge. */
  verified: number;
}

/** The table is created with the rest of the schema (src/store/db.ts). */
export function insertPrWatch(db: DatabaseSync, row: Omit<PrWatchRow, 'unreachable_since'>): void {
  db.prepare('INSERT OR REPLACE INTO pr_watches (run_id, project, ticket, pr_url, since, unreachable_since, verified) VALUES (?, ?, ?, ?, ?, NULL, ?)')
    .run(row.run_id, row.project, row.ticket, row.pr_url, row.since, row.verified);
}

function markVerified(db: DatabaseSync, runId: string): void {
  db.prepare('UPDATE pr_watches SET verified = 1 WHERE run_id = ?').run(runId);
}

export function listPrWatches(db: DatabaseSync): PrWatchRow[] {
  return db.prepare('SELECT run_id, project, ticket, pr_url, since, unreachable_since, verified FROM pr_watches ORDER BY since').all() as unknown as PrWatchRow[];
}

export function deletePrWatch(db: DatabaseSync, runId: string): void {
  db.prepare('DELETE FROM pr_watches WHERE run_id = ?').run(runId);
}

function setUnreachable(db: DatabaseSync, runId: string, since: string | null): void {
  db.prepare('UPDATE pr_watches SET unreachable_since = ? WHERE run_id = ?').run(since, runId);
}

// ---- watcher --------------------------------------------------------------------------------------------

/** What the supervisor supplies; none of these may reject except `check`. */
export interface PrWatchHost {
  db: DatabaseSync;
  now: () => Date;
  intervalMs: number;
  /**
   * GitHub's step for this row (read with the project's own token), requiring auto-merge until the row is verified.
   * Rejects when GitHub cannot answer.
   */
  check: (row: PrWatchRow) => Promise<PrStep>;
  /**
   * Writes the decision to Workbench (when the ticket is still in review), logs it and ends the run row. Resolves
   * false when the write failed and should be retried at the next check (the watch is kept).
   */
  finish: (row: PrWatchRow, decision: Extract<Decision, { kind: 'done' | 'blocked' }>) => Promise<boolean>;
  logError: (row: PrWatchRow | undefined, message: string) => void;
}

export class PrWatches {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly host: PrWatchHost) {}

  /** Starts the periodic check when any PR is watched. Idempotent. */
  start(): void {
    if (this.timer !== undefined || listPrWatches(this.host.db).length === 0) return;
    this.timer = setInterval(() => void this.recheck(), this.host.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  /** One pass over every watched PR. Never rejects; overlapping calls share the pass in flight. */
  recheck(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight;
    this.inFlight = this.checkAll().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async checkAll(): Promise<void> {
    try {
      for (const row of listPrWatches(this.host.db)) await this.checkRow(row);
      if (listPrWatches(this.host.db).length === 0) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    } catch (error) {
      try {
        this.host.logError(undefined, errorMessage(error));
      } catch {
        // The DB is gone (shutdown): nothing else to do.
      }
    }
  }

  private async checkRow(row: PrWatchRow): Promise<void> {
    let step: PrStep;
    try {
      step = await this.host.check(row);
    } catch (error) {
      // Logged once per outage; the PR stays watched and the ticket stays in review.
      if (row.unreachable_since === null) {
        setUnreachable(this.host.db, row.run_id, this.host.now().toISOString());
        this.host.logError(row, `GitHub did not answer about ${row.pr_url}: ${errorMessage(error)}`);
      }
      return;
    }
    if (row.unreachable_since !== null) setUnreachable(this.host.db, row.run_id, null);
    if (step.kind === 'wait') {
      if (row.verified === 0) markVerified(this.host.db, row.run_id);
      return;
    }
    if (await this.host.finish(row, step.decision)) deletePrWatch(this.host.db, row.run_id);
  }
}
