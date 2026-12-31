import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import type { OutboxAnswer, OutboxPost, WorkbenchOutbox } from '../workbench-outbox.js';

export type UsageSource = 'coordinator' | 'leon_chat' | 'triage' | 'audit' | 'blog' | 'live_check' | 'router' | 'shadow_judge' | 'start_check' | 'question_check' | 'release_reviewer' | 'close_judge' | 'usage_probe';

export const UNATTRIBUTED = 'unattributed';

export type UsageFlag = 'interrupted' | 'output_placeholder' | 'usage_unknown';

export interface ModelTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface UsageRow {
  key: string;
  sessionId: string;
  ticketId: string | null;
  source: UsageSource;
  runId: string | null;
  attempt: number | null;
  chosenModel: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  estimatedCostUsd: number | null;
  modelUsage: Record<string, ModelTokens> | null;
  flags: UsageFlag[];
  recordedAt: string;
}

export function unknownUsage(): Pick<UsageRow, 'model' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'estimatedCostUsd' | 'modelUsage'> {
  return { model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, estimatedCostUsd: null, modelUsage: null };
}

export interface UsageRowPoster {
  post(row: UsageRow): Promise<'taken' | 'refused'>;
}

export function usageRowKey(sessionId: string, ticketId: string | null, turn?: string): string {
  const base = `${sessionId}:${ticketId ?? UNATTRIBUTED}`;
  return turn === undefined ? base : `${base}:${turn}`;
}

const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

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
    chosenModel: textOrNull(record['chosen_model']),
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

const FILLABLE: ReadonlyArray<[column: string, value: (row: UsageRow) => string | number | null]> = [
  ['run_id', (row) => row.runId],
  ['attempt', (row) => row.attempt],
  ['chosen_model', (row) => row.chosenModel],
  ['model', (row) => row.model],
  ['input_tokens', (row) => row.inputTokens],
  ['output_tokens', (row) => row.outputTokens],
  ['cache_read_tokens', (row) => row.cacheReadTokens],
  ['cache_write_tokens', (row) => row.cacheWriteTokens],
  ['estimated_cost_usd', (row) => row.estimatedCostUsd],
  ['model_usage', (row) => (row.modelUsage === null ? null : JSON.stringify(row.modelUsage))],
  ['quality_flags', (row) => (row.flags.length === 0 ? null : JSON.stringify([...new Set(row.flags)].sort()))],
];

const isMeasured = (row: UsageRow): boolean =>
  row.flags.length === 0 && [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens].every((count) => count !== null);

const FIRST_REPORT_COLUMNS: ReadonlySet<string> = new Set(['run_id', 'attempt', 'chosen_model']);

function clearInterrupted(db: DatabaseSync, key: string, reported: readonly string[]): void {
  const cleared = [...reported.filter((column) => !FIRST_REPORT_COLUMNS.has(column)), 'quality_flags'];
  db.prepare(`UPDATE usage_rows SET ${cleared.map((column) => `${column} = NULL`).join(', ')}
    WHERE key = ? AND EXISTS (SELECT 1 FROM json_each(quality_flags) WHERE value = 'interrupted')`).run(key);
}

function storeRow(db: DatabaseSync, row: UsageRow): void {
  const values = FILLABLE.map(([, value]) => value(row));
  const inserted = db.prepare(`INSERT OR IGNORE INTO usage_rows (key, session_id, ticket_id, source, recorded_at, ${FILLABLE.map(([column]) => column).join(', ')})
    VALUES (?, ?, ?, ?, ?, ${FILLABLE.map(() => '?').join(', ')})`).run(row.key, row.sessionId, row.ticketId, row.source, row.recordedAt, ...values).changes;
  if (Number(inserted) > 0) return;
  const filled = FILLABLE.filter(([, value]) => value(row) !== null);
  if (filled.length === 0) return;
  if (isMeasured(row)) clearInterrupted(db, row.key, filled.map(([column]) => column));
  const changed = filled.map(([column]) => `${column} IS NULL`).join(' OR ');
  db.prepare(`UPDATE usage_rows SET ${filled.map(([column]) => `${column} = COALESCE(${column}, ?)`).join(', ')}, posted_at = NULL
    WHERE key = ? AND (${changed})`).run(...filled.map(([, value]) => value(row)), row.key);
}

function markPosted(db: DatabaseSync, row: UsageRow, at: string): void {
  db.prepare(`UPDATE usage_rows SET posted_at = ? WHERE key = ? AND ${FILLABLE.map(([column]) => `${column} IS ?`).join(' AND ')}`)
    .run(at, row.key, ...FILLABLE.map(([, value]) => value(row)));
}

export interface UsageRowSink {
  record(row: UsageRow): void;
}

export interface UsageRowSinkDeps {
  db: DatabaseSync;
  outbox: WorkbenchOutbox;
  poster: UsageRowPoster | undefined;
  onError?: (message: string) => void;
  now?: () => Date;
}

export function createUsageRowSink(deps: UsageRowSinkDeps): UsageRowSink {
  const now = deps.now ?? (() => new Date());
  let lastError: string | undefined;

  const tell = (message: string): void => {
    if (message === lastError) return;
    lastError = message;
    try {
      deps.onError?.(message);
    } catch {}
  };

  const pending = (limit: number): UsageRow[] =>
    deps.db.prepare('SELECT * FROM usage_rows WHERE posted_at IS NULL AND refused_at IS NULL ORDER BY recorded_at LIMIT ?').all(limit).map(rowOf);

  const refuse = (row: UsageRow, at: string): void => {
    deps.db.prepare('UPDATE usage_rows SET refused_at = ? WHERE key = ?').run(at, row.key);
  };

  const post = async (poster: UsageRowPoster, row: UsageRow): Promise<OutboxAnswer> => {
    let answer: 'taken' | 'refused';
    try {
      answer = await poster.post(row);
    } catch (error) {
      tell(`usage row not posted: ${errorMessage(error)}`);
      return 'unanswered';
    }
    const at = now().toISOString();
    if (answer === 'refused') {
      refuse(row, at);
      tell(`usage row refused by Workbench: ${row.key}`);
      return 'settled';
    }
    markPosted(deps.db, row, at);
    lastError = undefined;
    return 'settled';
  };

  const postOf = (poster: UsageRowPoster, row: UsageRow): OutboxPost => ({
    key: `usage_row:${row.key}`,
    lost: `the token use of one session${row.ticketId === null ? '' : ` on ${row.ticketId}`}`,
    send: () => post(poster, row),
    giveUp: () => refuse(row, now().toISOString()),
  });

  const { poster } = deps;
  if (poster !== undefined) deps.outbox.add({ pending: (limit) => pending(limit).map((row) => postOf(poster, row)), tell });

  return {
    record(row) {
      try {
        storeRow(deps.db, row);
        const cutoff = new Date(now().getTime() - RETENTION_DAYS * DAY_MS).toISOString();
        const dropped = deps.db.prepare('DELETE FROM usage_rows WHERE recorded_at < ? AND posted_at IS NULL AND refused_at IS NULL').run(cutoff).changes;
        deps.db.prepare('DELETE FROM usage_rows WHERE recorded_at < ?').run(cutoff);
        if (Number(dropped) > 0) tell(`${dropped} usage rows dropped unposted after ${RETENTION_DAYS} days`);
      } catch (error) {
        tell(`usage row not stored: ${errorMessage(error)}`);
        return;
      }
      void deps.outbox.flush();
    },
  };
}

export function unsentUsageTimes(db: DatabaseSync): string[] {
  return db.prepare('SELECT recorded_at FROM usage_rows WHERE posted_at IS NULL AND refused_at IS NULL').all().map((row) => String(row['recorded_at']));
}

export interface TicketUsage {
  ticket: string;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  unmeasuredRows: number;
}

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

export function ticketUsageRows(db: DatabaseSync, now: Date, days: number): UsageRow[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.prepare('SELECT * FROM usage_rows WHERE ticket_id IS NOT NULL AND recorded_at >= ? ORDER BY recorded_at, key').all(since).map(rowOf);
}

export interface SourceUsage {
  source: UsageSource;
  sessions: number;
  estimatedCostUsd: number;
  unmeasuredRows: number;
}

export function usageBySource(db: DatabaseSync, now: Date, days: number): SourceUsage[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.prepare(`SELECT source, COUNT(DISTINCT session_id) AS sessions, SUM(estimated_cost_usd) AS estimated_cost_usd,
      SUM(estimated_cost_usd IS NULL) AS unmeasured
    FROM usage_rows WHERE recorded_at >= ? GROUP BY source ORDER BY COALESCE(SUM(estimated_cost_usd), 0) DESC`).all(since)
    .map((row) => ({
      source: String(row['source']) as UsageSource,
      sessions: Number(row['sessions']),
      estimatedCostUsd: Math.round(Number(row['estimated_cost_usd'] ?? 0) * 100) / 100,
      unmeasuredRows: Number(row['unmeasured'] ?? 0),
    }));
}
