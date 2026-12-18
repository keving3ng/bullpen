/**
 * BULLPEN-219: one Claude usage row per session and ticket, for Workbench's per-ticket usage view. Bullpen's own SDK
 * queries and the coordinators it starts on Jonas keep no Claude Code logs under ~/.claude, so Bullpen reports them.
 *
 * A row is stored here first (the outbox), keyed by session id plus ticket id, then posted. The key is the
 * idempotency key on both sides: storing a row twice (a retried report, a ticket's claim moved to another run that
 * reports the same session again) keeps the first, and Workbench answers a key it already holds with 409, which counts
 * as posted. A row Workbench did not take (down, or the endpoint not live yet) stays here and goes with the next post.
 *
 * Work with no ticket (Leon's chat, triage, the audit) is filed under no ticket: Workbench's unattributed bucket.
 * Its SDK sessions are resumed across turns, so each turn's row also carries the turn's result id in its key.
 * Dollars are list-price estimates, never a bill: the row's field says so (`estimated_cost_usd`).
 */
import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';

/** Where the usage came from: a coordinator run, or one of Bullpen's own SDK workloads (src/usage/model-calls.ts). */
export type UsageSource = 'coordinator' | 'leon_chat' | 'triage' | 'audit' | 'blog' | 'live_check' | 'router' | 'shadow_judge';

export const UNATTRIBUTED = 'unattributed';

export interface UsageRow {
  key: string;
  sessionId: string;
  /** Null: no ticket, Workbench's unattributed bucket. */
  ticketId: string | null;
  source: UsageSource;
  /** Every model the session used, comma separated. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  /** ISO time the row was made. */
  recordedAt: string;
}

export interface UsageRowPoster {
  /** Posts one row. A key Workbench already holds counts as posted; any other failure throws. */
  post(row: UsageRow): Promise<void>;
}

/** The idempotency key: session plus ticket, plus the turn for a resumed session whose turns are rows of their own. */
export function usageRowKey(sessionId: string, ticketId: string | null, turn?: string): string {
  const base = `${sessionId}:${ticketId ?? UNATTRIBUTED}`;
  return turn === undefined ? base : `${base}:${turn}`;
}

/** Rows are kept this long, posted or not: a Workbench that never takes them does not grow the table without end. */
const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
/** At most this many pending rows per post round, so a long outage drains over several rounds. */
const POST_BATCH = 50;

function rowOf(record: Record<string, unknown>): UsageRow {
  return {
    key: String(record['key']),
    sessionId: String(record['session_id']),
    ticketId: record['ticket_id'] === null ? null : String(record['ticket_id']),
    source: String(record['source']) as UsageSource,
    model: String(record['model']),
    inputTokens: Number(record['input_tokens']),
    outputTokens: Number(record['output_tokens']),
    cacheReadTokens: Number(record['cache_read_tokens']),
    cacheWriteTokens: Number(record['cache_write_tokens']),
    estimatedCostUsd: Number(record['estimated_cost_usd']),
    recordedAt: String(record['recorded_at']),
  };
}

export interface UsageRowSink {
  /** Stores the row (a key already stored keeps the first) and starts a post round. Never throws. */
  record(row: UsageRow): void;
  /** Posts every pending row; single flight, so a round already running is joined. */
  flush(): Promise<void>;
}

export interface UsageRowSinkDeps {
  db: DatabaseSync;
  poster: UsageRowPoster | undefined;
  /** Told once per round that stopped on a failed post. */
  onError?: (message: string) => void;
  now?: () => Date;
}

export function createUsageRowSink(deps: UsageRowSinkDeps): UsageRowSink {
  const now = deps.now ?? (() => new Date());
  let round: Promise<void> | undefined;

  const pending = (): UsageRow[] =>
    deps.db.prepare('SELECT * FROM usage_rows WHERE posted_at IS NULL ORDER BY recorded_at LIMIT ?').all(POST_BATCH).map(rowOf);

  const postAll = async (poster: UsageRowPoster): Promise<void> => {
    for (const row of pending()) {
      try {
        await poster.post(row);
      } catch (error) {
        // Stop the round: the next row would most likely fail the same way. The row stays pending for the next round.
        deps.onError?.(`usage row not posted: ${errorMessage(error)}`);
        return;
      }
      deps.db.prepare('UPDATE usage_rows SET posted_at = ? WHERE key = ?').run(now().toISOString(), row.key);
    }
  };

  const flush = (): Promise<void> => {
    const poster = deps.poster;
    if (poster === undefined) return Promise.resolve();
    // A locked database must not reject a flush nobody awaits: it is told, and the rows wait for the next round.
    round ??= postAll(poster)
      .catch((error: unknown) => { deps.onError?.(`usage rows not read: ${errorMessage(error)}`); })
      .finally(() => { round = undefined; });
    return round;
  };

  return {
    record(row) {
      try {
        deps.db.prepare(`INSERT OR IGNORE INTO usage_rows (key, session_id, ticket_id, source, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, estimated_cost_usd, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(row.key, row.sessionId, row.ticketId, row.source, row.model, row.inputTokens, row.outputTokens,
            row.cacheReadTokens, row.cacheWriteTokens, row.estimatedCostUsd, row.recordedAt);
        const cutoff = new Date(now().getTime() - RETENTION_DAYS * DAY_MS).toISOString();
        deps.db.prepare('DELETE FROM usage_rows WHERE recorded_at < ?').run(cutoff);
      } catch (error) {
        // A full or locked database must not fail the run or the reply: the row is lost, the work goes on.
        deps.onError?.(`usage row not stored: ${errorMessage(error)}`);
        return;
      }
      void flush();
    },
    flush,
  };
}

export interface TicketUsage {
  /** `unattributed` for work with no ticket. */
  ticket: string;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
}

/** The Usage tab's per-ticket table over the last `days` days, costliest first, with no-ticket work as `unattributed`. */
export function usageByTicket(db: DatabaseSync, now: Date, days: number): TicketUsage[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.prepare(`SELECT COALESCE(ticket_id, ?) AS ticket, COUNT(DISTINCT session_id) AS sessions,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(cache_write_tokens) AS cache_write_tokens, SUM(estimated_cost_usd) AS estimated_cost_usd
    FROM usage_rows WHERE recorded_at >= ? GROUP BY ticket ORDER BY estimated_cost_usd DESC`).all(UNATTRIBUTED, since)
    .map((row) => ({
      ticket: String(row['ticket']),
      sessions: Number(row['sessions']),
      inputTokens: Number(row['input_tokens']),
      outputTokens: Number(row['output_tokens']),
      cacheReadTokens: Number(row['cache_read_tokens']),
      cacheWriteTokens: Number(row['cache_write_tokens']),
      estimatedCostUsd: Math.round(Number(row['estimated_cost_usd']) * 100) / 100,
    }));
}
