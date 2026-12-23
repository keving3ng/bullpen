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
 *
 * The receiver is Workbench's BENCH-237 (POST /api/usage-rows). A count Bullpen did not measure is null, never 0: an
 * attempt stopped before Claude reported it, a streamed output count (a placeholder), a turn whose totals are unknown.
 * Storing a key again only fills what is still unknown and never changes a measured value or `recorded_at`, as
 * Workbench's reconcile does; a filled row goes out again, and Workbench answers 200 (filled) or 409 (nothing new).
 * So an attempt's row is stored as soon as its session is known (a crash or restart still leaves it, unknown), and
 * its numbers fill it when the attempt ends. One exception (BULLPEN-387): a row stored `interrupted` holds streamed
 * counts, not measured ones, so a later fully measured report of the same key replaces its counts, cost, models and
 * flags.
 */
import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';

/** Where the usage came from: a coordinator run, or one of Bullpen's own SDK workloads (src/usage/model-calls.ts). */
export type UsageSource = 'coordinator' | 'leon_chat' | 'triage' | 'audit' | 'blog' | 'live_check' | 'router' | 'shadow_judge';

export const UNATTRIBUTED = 'unattributed';

/**
 * Why a row's numbers are not the whole story (Workbench's `quality_flags`): `interrupted`, the attempt or call ended
 * without its result line; `output_placeholder`, the output count was only streamed, so it is sent as unknown;
 * `usage_unknown`, a result came but its own totals cannot be known (a resumed session without a starting point).
 */
export type UsageFlag = 'interrupted' | 'output_placeholder' | 'usage_unknown';

/** One model's share of a row, as measured (null: not measured). Kept by Bullpen; Workbench takes one model text. */
export interface ModelTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface UsageRow {
  key: string;
  sessionId: string;
  /** Null: no ticket, Workbench's unattributed bucket. */
  ticketId: string | null;
  source: UsageSource;
  /** The coordinator run and its attempt number (1 is the first); null for Bullpen's own SDK work. */
  runId: string | null;
  attempt: number | null;
  /** Every model the session used, comma separated; null when none was measured. */
  model: string | null;
  /** Null: not measured (never a stand-in 0). */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** List-price estimate, never a bill; null when nothing was measured. */
  estimatedCostUsd: number | null;
  /** Per model, when the source gave it. */
  modelUsage: Record<string, ModelTokens> | null;
  flags: UsageFlag[];
  /** ISO time the row was first stored. */
  recordedAt: string;
}

/** The row of work that has started but reported nothing yet: every number unknown. */
export function unknownUsage(): Pick<UsageRow, 'model' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'estimatedCostUsd' | 'modelUsage'> {
  return { model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, estimatedCostUsd: null, modelUsage: null };
}

export interface UsageRowPoster {
  /**
   * Posts one row: `taken` (a key Workbench already holds is taken too), or `refused` when Workbench read the row and
   * will never take it. A failure that may pass (Workbench down, the endpoint not live yet) throws.
   */
  post(row: UsageRow): Promise<'taken' | 'refused'>;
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

const numberOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function rowOf(record: Record<string, unknown>): UsageRow {
  const modelUsage = textOrNull(record['model_usage']);
  const flags = textOrNull(record['quality_flags']);
  return {
    key: String(record['key']),
    sessionId: String(record['session_id']),
    ticketId: textOrNull(record['ticket_id']),
    source: String(record['source']) as UsageSource,
    runId: textOrNull(record['run_id']),
    attempt: numberOrNull(record['attempt']),
    model: textOrNull(record['model']),
    inputTokens: numberOrNull(record['input_tokens']),
    outputTokens: numberOrNull(record['output_tokens']),
    cacheReadTokens: numberOrNull(record['cache_read_tokens']),
    cacheWriteTokens: numberOrNull(record['cache_write_tokens']),
    estimatedCostUsd: numberOrNull(record['estimated_cost_usd']),
    modelUsage: modelUsage === null ? null : (JSON.parse(modelUsage) as Record<string, ModelTokens>),
    flags: flags === null ? [] : (JSON.parse(flags) as UsageFlag[]),
    recordedAt: String(record['recorded_at']),
  };
}

/** Columns a later report of the same key may fill while they are unknown; a known value is never changed (but see replaceInterrupted). */
const FILLABLE: ReadonlyArray<[column: string, value: (row: UsageRow) => string | number | null]> = [
  ['run_id', (row) => row.runId],
  ['attempt', (row) => row.attempt],
  ['model', (row) => row.model],
  ['input_tokens', (row) => row.inputTokens],
  ['output_tokens', (row) => row.outputTokens],
  ['cache_read_tokens', (row) => row.cacheReadTokens],
  ['cache_write_tokens', (row) => row.cacheWriteTokens],
  ['estimated_cost_usd', (row) => row.estimatedCostUsd],
  ['model_usage', (row) => (row.modelUsage === null ? null : JSON.stringify(row.modelUsage))],
  ['quality_flags', (row) => (row.flags.length === 0 ? null : JSON.stringify([...new Set(row.flags)].sort()))],
];

/** The columns a measured report replaces on a row stored `interrupted` (BULLPEN-387); run, attempt and time stay. */
const MEASURED_COLUMNS: ReadonlySet<string> = new Set(['model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'estimated_cost_usd', 'model_usage', 'quality_flags']);

/** A report from a real result line: every count measured and nothing flagged. */
function isFullyMeasured(row: UsageRow): boolean {
  const counts = [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens];
  return row.flags.length === 0 && counts.every((count) => count !== null);
}

function isStoredInterrupted(db: DatabaseSync, key: string): boolean {
  const flags = textOrNull(db.prepare('SELECT quality_flags FROM usage_rows WHERE key = ?').get(key)?.['quality_flags']);
  return flags !== null && (JSON.parse(flags) as UsageFlag[]).includes('interrupted');
}

/** BULLPEN-387: the stored row's streamed counts and flags give way to the measured ones, and it is pending again. */
function replaceInterrupted(db: DatabaseSync, row: UsageRow): void {
  const columns = FILLABLE.filter(([column]) => MEASURED_COLUMNS.has(column));
  db.prepare(`UPDATE usage_rows SET ${columns.map(([column]) => `${column} = ?`).join(', ')}, posted_at = NULL WHERE key = ?`)
    .run(...columns.map(([, value]) => value(row)), row.key);
}

/**
 * Stores a new row, or fills an existing one's unknowns (and sends it again when anything was filled). A fully
 * measured report of a row stored `interrupted` replaces its counts first.
 */
function storeRow(db: DatabaseSync, row: UsageRow): void {
  const values = FILLABLE.map(([, value]) => value(row));
  const inserted = db.prepare(`INSERT OR IGNORE INTO usage_rows (key, session_id, ticket_id, source, recorded_at, ${FILLABLE.map(([column]) => column).join(', ')})
    VALUES (?, ?, ?, ?, ?, ${FILLABLE.map(() => '?').join(', ')})`).run(row.key, row.sessionId, row.ticketId, row.source, row.recordedAt, ...values).changes;
  if (Number(inserted) > 0) return;
  if (isFullyMeasured(row) && isStoredInterrupted(db, row.key)) replaceInterrupted(db, row);
  const filled = FILLABLE.filter(([, value]) => value(row) !== null);
  if (filled.length === 0) return;
  // Only columns still NULL take the new value; a row that changed is pending again (a refused one stays refused).
  const changed = filled.map(([column]) => `${column} IS NULL`).join(' OR ');
  db.prepare(`UPDATE usage_rows SET ${filled.map(([column]) => `${column} = COALESCE(${column}, ?)`).join(', ')}, posted_at = NULL
    WHERE key = ? AND (${changed})`).run(...filled.map(([, value]) => value(row)), row.key);
}

export interface UsageRowSink {
  /** Stores the row (a key already stored only has its unknowns filled) and starts a post round. Never throws. */
  record(row: UsageRow): void;
  /** Posts every pending row; single flight, so a round already running is joined and runs once more. */
  flush(): Promise<void>;
}

export interface UsageRowSinkDeps {
  db: DatabaseSync;
  poster: UsageRowPoster | undefined;
  /** Told each new failure (a repeat is told again only after a post went through). May throw: it is caught. */
  onError?: (message: string) => void;
  now?: () => Date;
}

export function createUsageRowSink(deps: UsageRowSinkDeps): UsageRowSink {
  const now = deps.now ?? (() => new Date());
  let round: Promise<void> | undefined;
  /** A row was stored while a round ran: it was not in that round's read, so another round follows. */
  let again = false;
  let lastError: string | undefined;

  // The same failure is told once (not on every turn of a long outage), and again once a post has gone through.
  // A reporter that throws (its own database locked) must not fail the run or the reply that stored the row.
  const tell = (message: string): void => {
    if (message === lastError) return;
    lastError = message;
    try {
      deps.onError?.(message);
    } catch {
      // Nothing more to do: the rows are kept, and the next round tries again.
    }
  };

  const pending = (): UsageRow[] =>
    deps.db.prepare('SELECT * FROM usage_rows WHERE posted_at IS NULL AND refused_at IS NULL ORDER BY recorded_at LIMIT ?').all(POST_BATCH).map(rowOf);

  /** `more` when the batch went out whole and was full; `failed` when a post failed and the round should stop. */
  const postBatch = async (poster: UsageRowPoster): Promise<'more' | 'done' | 'failed'> => {
    const rows = pending();
    for (const row of rows) {
      let answer: 'taken' | 'refused';
      try {
        answer = await poster.post(row);
      } catch (error) {
        // Stop the round: the next row would most likely fail the same way. The row stays pending for the next round.
        tell(`usage row not posted: ${errorMessage(error)}`);
        return 'failed';
      }
      const at = now().toISOString();
      if (answer === 'refused') {
        deps.db.prepare('UPDATE usage_rows SET refused_at = ? WHERE key = ?').run(at, row.key);
        tell(`usage row refused by Workbench: ${row.key}`);
        continue;
      }
      deps.db.prepare('UPDATE usage_rows SET posted_at = ? WHERE key = ?').run(at, row.key);
      lastError = undefined;
    }
    return rows.length === POST_BATCH ? 'more' : 'done';
  };

  const postAll = async (poster: UsageRowPoster): Promise<void> => {
    let state: 'more' | 'done' | 'failed';
    do {
      again = false;
      state = await postBatch(poster);
      // A full batch went out, or rows came in meanwhile: read again. A failed post ends the round until the next row.
    } while (state === 'more' || (state === 'done' && again));
  };

  const flush = (): Promise<void> => {
    const poster = deps.poster;
    if (poster === undefined) return Promise.resolve();
    if (round !== undefined) {
      again = true;
      return round;
    }
    // A locked database must not reject a flush nobody awaits: it is told, and the rows wait for the next round.
    round = postAll(poster)
      .catch((error: unknown) => { tell(`usage rows not read: ${errorMessage(error)}`); })
      .finally(() => { round = undefined; });
    return round;
  };

  return {
    record(row) {
      try {
        storeRow(deps.db, row);
        const cutoff = new Date(now().getTime() - RETENTION_DAYS * DAY_MS).toISOString();
        const dropped = deps.db.prepare('DELETE FROM usage_rows WHERE recorded_at < ? AND posted_at IS NULL AND refused_at IS NULL').run(cutoff).changes;
        deps.db.prepare('DELETE FROM usage_rows WHERE recorded_at < ?').run(cutoff);
        if (Number(dropped) > 0) tell(`${dropped} usage rows dropped unposted after ${RETENTION_DAYS} days`);
      } catch (error) {
        // A full or locked database must not fail the run or the reply: the row is lost, the work goes on.
        tell(`usage row not stored: ${errorMessage(error)}`);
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
  /** Rows with a count not measured (left out of the sums, not counted as zero): stopped attempts, unknown turns. */
  unmeasuredRows: number;
}

/** The Usage tab's per-ticket table over the last `days` days, costliest first, with no-ticket work as `unattributed`. */
export function usageByTicket(db: DatabaseSync, now: Date, days: number): TicketUsage[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.prepare(`SELECT COALESCE(ticket_id, ?) AS ticket, COUNT(DISTINCT session_id) AS sessions,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(cache_write_tokens) AS cache_write_tokens, SUM(estimated_cost_usd) AS estimated_cost_usd,
      SUM(input_tokens IS NULL OR output_tokens IS NULL OR cache_read_tokens IS NULL OR cache_write_tokens IS NULL) AS unmeasured
    FROM usage_rows WHERE recorded_at >= ? GROUP BY ticket ORDER BY COALESCE(estimated_cost_usd, 0) DESC`).all(UNATTRIBUTED, since)
    .map((row) => ({
      ticket: String(row['ticket']),
      sessions: Number(row['sessions']),
      inputTokens: Number(row['input_tokens'] ?? 0),
      outputTokens: Number(row['output_tokens'] ?? 0),
      cacheReadTokens: Number(row['cache_read_tokens'] ?? 0),
      cacheWriteTokens: Number(row['cache_write_tokens'] ?? 0),
      estimatedCostUsd: Math.round(Number(row['estimated_cost_usd'] ?? 0) * 100) / 100,
      unmeasuredRows: Number(row['unmeasured'] ?? 0),
    }));
}
