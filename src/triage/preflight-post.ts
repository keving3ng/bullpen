import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { PreflightPoster, PreflightReason, PreflightWireResult, WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { failingSince } from '../retry-limit.js';
import { activeHold } from '../store/holds.js';
import type { OutboxAnswer, OutboxPost, WorkbenchOutbox } from '../workbench-outbox.js';
import { CAPABILITY_STALE_MS } from './capability-ledger.js';
import type { CapabilityGap, CapabilityReason, CapabilityVerdict } from './preflight.js';

const MS_PER_SECOND = 1_000;
const RESULTS_PER_POST = 500;
const REASONS_PER_RESULT = 5;
const CONFIG_KEY = 'config';
const RETRY_KEY = 'preflight_results';
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);
const HELD: PreflightReason = { code: 'held', owner: 'kevin', message: 'on hold in Bullpen' };

const WIRE_REASONS: Record<CapabilityReason, Pick<PreflightReason, 'code' | 'message'>> = {
  code_in_docs_project: { code: 'scope', message: 'asks for code in a project where runs only write documentation' },
  needs_kevins_mac: { code: 'unsupported', message: 'needs Kevin\'s Mac, which runs cannot reach' },
  needs_bigger_model: { code: 'unsupported', message: 'needs a bigger model or more effort than runs use' },
  no_deploy: { code: 'infrastructure', message: 'asks for a deploy, and the project has none' },
  bullpen_data: { code: 'permission', message: 'needs Bullpen\'s own database, which runs cannot read' },
  other_repo: { code: 'scope', message: 'needs a repository outside the ticket\'s project' },
  no_ticket_text: { code: 'scope', message: 'has no description or acceptance to check' },
  no_bullpen_project: { code: 'missing_project', message: 'no Bullpen project runs this Workbench project' },
  stale_evidence: { code: 'other', message: 'the last check is out of date' },
  not_assessed: { code: 'other', message: 'not checked yet' },
};

type SweptTicket = Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'dependsOn' | 'blockedBy'>;

export interface PreflightPostDeps {
  db: DatabaseSync;
  outbox: WorkbenchOutbox;
  poster: PreflightPoster;
  fingerprint: () => string;
  everySeconds: number;
  now: () => Date;
  onError: (message: string) => void;
}

export interface PreflightPosts {
  beforeSweep(tickets: readonly SweptTicket[]): Promise<void>;
  afterSweep(): void;
}

interface PendingResult {
  checkedAt: string;
  sent: string;
  result: PreflightWireResult;
}

function outcomeOf(verdict: CapabilityVerdict, reasons: readonly PreflightReason[]): PreflightWireResult['outcome'] {
  if (reasons.length === 0 && verdict === 'supported') return 'executable';
  return reasons.some((reason) => reason.code === 'unsupported' || reason.code === 'missing_project') ? 'unsupported' : 'refused';
}

function toPending(row: Record<string, unknown>, held: boolean): PendingResult {
  const checkedAt = String(row['checked_at']);
  const gaps = (JSON.parse(String(row['gaps'])) as CapabilityGap[]).map((gap) => ({ ...WIRE_REASONS[gap.reason], owner: gap.owner }));
  const reasons = [...(held ? [HELD] : []), ...gaps].slice(0, REASONS_PER_RESULT);
  const outcome = outcomeOf(String(row['verdict']) as CapabilityVerdict, reasons);
  return { checkedAt, sent: `${checkedAt} ${held ? HELD.code : ''}`, result: { task_id: String(row['ticket']), task_version: Number(row['version']), outcome, reasons } };
}

function sentValue(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT sent FROM preflight_posts WHERE key = ?').get(key);
  return row === undefined ? undefined : String(row['sent']);
}

function markSent(db: DatabaseSync, key: string, sent: string): void {
  db.prepare('INSERT OR REPLACE INTO preflight_posts (key, sent) VALUES (?, ?)').run(key, sent);
}

function unsentResults(db: DatabaseSync, fingerprint: string, now: Date): PendingResult[] {
  const freshSince = new Date(now.getTime() - CAPABILITY_STALE_MS).toISOString();
  return db.prepare('SELECT ticket, version, verdict, gaps, checked_at FROM capability_verdicts WHERE closed_at IS NULL AND fingerprint = ? AND checked_at >= ? ORDER BY checked_at, ticket')
    .all(fingerprint, freshSince)
    .map((row) => toPending(row, activeHold(db, String(row['ticket']), now) !== undefined))
    .filter((pending) => sentValue(db, pending.result.task_id) !== pending.sent);
}

function batches(results: readonly PendingResult[]): PendingResult[][] {
  const grouped: PendingResult[][] = [];
  for (const pending of results) {
    const last = grouped.at(-1);
    if (last !== undefined && last.length < RESULTS_PER_POST && last[0]?.checkedAt === pending.checkedAt) last.push(pending);
    else grouped.push([pending]);
  }
  return grouped;
}

function basisOf(ticket: SweptTicket, held: boolean): string {
  const links = [ticket.dependsOn ?? [], ticket.blockedBy ?? []].map((ids) => [...ids].sort());
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance, links, held])).digest('hex');
}

export function unsentPreflightTimes(db: DatabaseSync): string[] {
  const since = failingSince(db, RETRY_KEY);
  return since === undefined ? [] : [since];
}

export function connectPreflightPosts(deps: PreflightPostDeps): PreflightPosts {
  const { db, poster } = deps;
  let lastError: string | undefined;

  const tell = (message: string): void => {
    if (message === lastError) return;
    lastError = message;
    deps.onError(message);
  };

  const attempt = async (send: () => Promise<void>, sentAs: () => void): Promise<OutboxAnswer> => {
    try {
      await send();
    } catch (error) {
      tell(`preflight not posted: ${errorMessage(error)}`);
      return error instanceof WorkbenchError && REFUSED_STATUSES.has(error.status) ? 'kept' : 'unanswered';
    }
    sentAs();
    lastError = undefined;
    return 'settled';
  };

  const markBatch = (batch: readonly PendingResult[]): void => {
    for (const pending of batch) markSent(db, pending.result.task_id, pending.sent);
  };

  const sendResults = (batch: readonly PendingResult[]): Promise<OutboxAnswer> => attempt(
    () => poster.record({
      checked_at: Date.parse(batch[0]?.checkedAt ?? '') / MS_PER_SECOND,
      ttl_seconds: CAPABILITY_STALE_MS / MS_PER_SECOND,
      next_check_seconds: deps.everySeconds,
      results: batch.map((pending) => pending.result),
    }),
    () => markBatch(batch),
  );

  const postResults = (batch: readonly PendingResult[]): OutboxPost => ({
    key: RETRY_KEY,
    lost: 'which tickets a run can do right now',
    send: () => sendResults(batch),
    giveUp: () => markBatch(batch),
  });

  deps.outbox.add({
    pending: (limit) => batches(unsentResults(db, deps.fingerprint(), deps.now())).map(postResults).slice(0, limit),
    tell,
  });

  return {
    async beforeSweep(tickets) {
      const now = deps.now();
      const bases = new Map([[CONFIG_KEY, deps.fingerprint()]]);
      for (const ticket of tickets) {
        const id = ticket.id.toUpperCase();
        bases.set(`basis:${id}`, basisOf(ticket, activeHold(db, id, now) !== undefined));
      }
      const markBases = (): void => {
        for (const [key, basis] of bases) markSent(db, key, basis);
      };
      const stale = [...bases].some(([key, basis]) => (sentValue(db, key) ?? basis) !== basis);
      if (stale) await attempt(() => poster.invalidate({ cause: 'permission', all: true }), markBases);
      else markBases();
    },
    afterSweep: () => { void deps.outbox.flush(); },
  };
}
