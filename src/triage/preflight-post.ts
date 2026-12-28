import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { PreflightPoster, PreflightReason, PreflightWireResult } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { activeHold } from '../store/holds.js';
import type { OutboxAnswer, WorkbenchOutbox } from '../workbench-outbox.js';
import { CAPABILITY_STALE_MS } from './capability-ledger.js';
import type { CapabilityGap, CapabilityReason, CapabilityVerdict } from './preflight.js';

const MS_PER_SECOND = 1_000;
const RESULTS_PER_POST = 500;
const REASONS_PER_RESULT = 5;
const CONFIG_KEY = 'config';
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);
const HELD: PreflightReason = { code: 'held', owner: 'kevin', message: 'on hold in Bullpen' };

const REASON_CODES: Record<CapabilityReason, PreflightReason['code']> = {
  code_in_docs_project: 'scope',
  needs_kevins_mac: 'unsupported',
  needs_bigger_model: 'unsupported',
  no_deploy: 'infrastructure',
  bullpen_data: 'permission',
  other_repo: 'scope',
  no_ticket_text: 'scope',
  no_bullpen_project: 'missing_project',
  stale_evidence: 'other',
  not_assessed: 'other',
};

export interface PreflightPostDeps {
  db: DatabaseSync;
  outbox: WorkbenchOutbox;
  poster: PreflightPoster;
  fingerprint: () => string;
  everySeconds: number;
  now: () => Date;
  onError: (message: string) => void;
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
  const ticket = String(row['ticket']);
  const checkedAt = String(row['checked_at']);
  const gaps = (JSON.parse(String(row['gaps'])) as CapabilityGap[]).map((gap) => ({ code: REASON_CODES[gap.reason], owner: gap.owner, message: gap.remedy }));
  const reasons = [...(held ? [HELD] : []), ...gaps].slice(0, REASONS_PER_RESULT);
  const outcome = outcomeOf(String(row['verdict']) as CapabilityVerdict, reasons);
  return { checkedAt, sent: `${checkedAt} ${held ? HELD.code : ''}`, result: { task_id: ticket, task_version: Number(row['version']), outcome, reasons } };
}

function sentValue(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT sent FROM preflight_posts WHERE key = ?').get(key);
  return row === undefined ? undefined : String(row['sent']);
}

function markSent(db: DatabaseSync, key: string, sent: string): void {
  db.prepare('INSERT OR REPLACE INTO preflight_posts (key, sent) VALUES (?, ?)').run(key, sent);
}

function unsentResults(db: DatabaseSync, now: Date): PendingResult[] {
  return db.prepare('SELECT ticket, version, verdict, gaps, checked_at FROM capability_verdicts WHERE closed_at IS NULL ORDER BY checked_at, ticket').all()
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

export interface PreflightPosts {
  around<T>(sweep: () => Promise<T>): Promise<T>;
}

export function connectPreflightPosts(deps: PreflightPostDeps): PreflightPosts {
  const { db, poster } = deps;
  let lastError: string | undefined;
  let sweeping = false;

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

  const postResults = (batch: readonly PendingResult[]) => (): Promise<OutboxAnswer> => attempt(
    () => poster.record({
      checked_at: Date.parse(batch[0]?.checkedAt ?? '') / MS_PER_SECOND,
      ttl_seconds: CAPABILITY_STALE_MS / MS_PER_SECOND,
      next_check_seconds: deps.everySeconds,
      results: batch.map((pending) => pending.result),
    }),
    () => {
      for (const pending of batch) markSent(db, pending.result.task_id, pending.sent);
    },
  );

  const invalidation = (): Array<() => Promise<OutboxAnswer>> => {
    const current = deps.fingerprint();
    const sent = sentValue(db, CONFIG_KEY);
    if (sent === undefined) markSent(db, CONFIG_KEY, current);
    if (sent === undefined || sent === current) return [];
    return [() => attempt(() => poster.invalidate({ cause: 'permission', all: true }), () => markSent(db, CONFIG_KEY, current))];
  };

  deps.outbox.add({
    pending: (limit) => (sweeping ? [...invalidation(), ...batches(unsentResults(db, deps.now())).map(postResults)].slice(0, limit) : []),
    tell,
  });

  return {
    async around(sweep) {
      sweeping = true;
      await deps.outbox.flush();
      try {
        return await sweep();
      } finally {
        void deps.outbox.flush();
      }
    },
  };
}
