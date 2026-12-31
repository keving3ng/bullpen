import type { DatabaseSync } from 'node:sqlite';
import { prBranchFor, revertBranchFor } from '../config.js';
import type { ChecksView, PullRef, PullView } from '../clients/github-pulls.js';
import { pullUrlOf, slugText } from '../clients/github-pulls.js';
import type { Decision } from './finalize.js';
import type { FixRequest } from './gauntlet.js';
import { errorMessage } from '../errors.js';
import { PR_WAIT_STATUSES } from '../workbench-contract.js';

export const PR_REVIEW_STATUS = 'review';
export const PR_REVIEW_OUTCOME = 'pr_open';
const PR_BLOCKER_CAUSE = 'dependency';
const PR_RESOLUTION = { owner: 'agent', action: 'Bullpen finishes the ticket when the PR merges, or reopens it if the PR closes unmerged or fails checks' };

function prOpenReason(url: string): string {
  return `PR ${url} is open and not merged yet`;
}

export function prOpenPatch(url: string): Record<string, unknown> {
  const reason = prOpenReason(url);
  return { status: 'blocked', reason, blocker: { cause: PR_BLOCKER_CAUSE, reason, resolution: { ...PR_RESOLUTION, url } } };
}

export function waitsOnPull(state: { status: string; blocker?: { cause: string; reason: string } | undefined }, url: string): boolean {
  if (!PR_WAIT_STATUSES.includes(state.status)) return false;
  if (state.status === PR_REVIEW_STATUS) return true;
  return state.blocker?.cause === PR_BLOCKER_CAUSE && state.blocker.reason === prOpenReason(url);
}
export const PR_BASE_BRANCH = 'main';

export interface PrExpectation {
  ticketId: string;
  ref: PullRef;
}

export type PrBlocked = Extract<Decision, { kind: 'blocked' }>;
export type PrOutcome = Extract<Decision, { kind: 'done' }> | PrBlocked | { kind: 'fix'; request: FixRequest };

export type PrStep =
  | { kind: 'merged'; decision: Extract<Decision, { kind: 'done' }> }
  | { kind: 'failed'; decision: PrBlocked; unread?: true }
  | { kind: 'fix'; decision: Extract<PrOutcome, { kind: 'fix' }> }
  | { kind: 'wait' };

function failed(url: string, why: string): PrStep {
  return { kind: 'failed', decision: { kind: 'blocked', reason: `pull request ${url} ${why}` } };
}

export function evaluatePull(pull: PullView, checks: ChecksView | undefined, expected: PrExpectation): PrStep {
  const url = pullUrlOf(expected.ref);
  const repo = slugText(expected.ref.slug).toLowerCase();
  const branches = [prBranchFor(expected.ticketId), revertBranchFor(expected.ticketId)];
  if (!branches.includes(pull.headRef) || pull.headRepo?.toLowerCase() !== repo) {
    return failed(url, `is from ${pull.headRepo ?? 'an unknown repository'}:${pull.headRef}, not ${branches.join(' or ')} of this repository`);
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
          summary: `Pull request ${url} was merged to ${PR_BASE_BRANCH}.`,
          evidence: { commit, release_id: commit, url, health: 'pr merged' },
        },
      },
    };
  }
  if (pull.state === 'closed') return failed(url, 'was closed without being merged');
  if (checks !== undefined && checks.failed.length > 0) return failed(url, `failed its checks: ${checks.failed.slice(0, 10).join(', ')}`);
  return { kind: 'wait' };
}

export interface PrWatchRow {
  run_id: string;
  project: string;
  ticket: string;
  pr_url: string;
  since: string;
  unreachable_since: string | null;
  write_refused_since: string | null;
}

export function insertPrWatch(db: DatabaseSync, row: Omit<PrWatchRow, 'unreachable_since' | 'write_refused_since'>): void {
  db.prepare('INSERT OR REPLACE INTO pr_watches (run_id, project, ticket, pr_url, since, unreachable_since) VALUES (?, ?, ?, ?, ?, NULL)')
    .run(row.run_id, row.project, row.ticket, row.pr_url, row.since);
}

export function listPrWatches(db: DatabaseSync): PrWatchRow[] {
  return db.prepare('SELECT run_id, project, ticket, pr_url, since, unreachable_since, write_refused_since FROM pr_watches ORDER BY since').all() as unknown as PrWatchRow[];
}

export function deletePrWatch(db: DatabaseSync, runId: string): void {
  db.prepare('DELETE FROM pr_watches WHERE run_id = ?').run(runId);
}

function setUnreachable(db: DatabaseSync, runId: string, since: string | null): void {
  db.prepare('UPDATE pr_watches SET unreachable_since = ? WHERE run_id = ?').run(since, runId);
}

export function setWriteRefused(db: DatabaseSync, runId: string, since: string | null): void {
  db.prepare('UPDATE pr_watches SET write_refused_since = ? WHERE run_id = ?').run(since, runId);
}

export interface PrWatchHost {
  db: DatabaseSync;
  now: () => Date;
  intervalMs: number;
  check: (row: PrWatchRow) => Promise<PrStep>;
  finish: (row: PrWatchRow, outcome: PrOutcome) => Promise<boolean>;
  logError: (row: PrWatchRow | undefined, message: string) => void;
}

export class PrWatches {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly host: PrWatchHost) {}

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
      } catch {}
    }
  }

  private async checkRow(row: PrWatchRow): Promise<void> {
    let step: PrStep;
    try {
      step = await this.host.check(row);
    } catch (error) {
      if (row.unreachable_since === null) {
        setUnreachable(this.host.db, row.run_id, this.host.now().toISOString());
        this.host.logError(row, `could not check ${row.pr_url}: ${errorMessage(error)}`);
      }
      return;
    }
    const stillUnread = step.kind === 'failed' && step.unread === true;
    if (row.unreachable_since !== null && !stillUnread) setUnreachable(this.host.db, row.run_id, null);
    if (step.kind === 'wait') {
      if (row.write_refused_since !== null) setWriteRefused(this.host.db, row.run_id, null);
      return;
    }
    if (await this.host.finish(row, step.decision)) deletePrWatch(this.host.db, row.run_id);
  }
}
