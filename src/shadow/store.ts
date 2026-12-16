import type { DatabaseSync } from 'node:sqlite';
import { SHADOW_RETENTION_DAYS } from './settings.js';
import type { ShadowFunction } from './settings.js';

/** A tool call a model made in a turn; `output` is what it got back (live: the real result, shadow: a replay or a stub). */
export interface ToolCall {
  name: string;
  input: unknown;
  output?: string;
}

export type ShadowVerdict = 'same' | 'better' | 'worse';

export interface ShadowTurnRecord {
  fn: ShadowFunction;
  ts: string;
  prompt: string;
  liveReply: string;
  shadowReply: string;
  liveTools: ToolCall[];
  shadowTools: ToolCall[];
  liveTokens: number;
  shadowTokens: number;
  liveMs: number;
  shadowMs: number;
  advisorCalls: number;
  /** Tokens and list-price cost of the advisor model in the candidate turn (0 when it was not consulted). */
  advisorTokens?: number;
  advisorCostUsd?: number;
  /** List-price cost of each side's turn (live: undefined when not known); the candidate's includes the advisor. */
  liveCostUsd?: number;
  shadowCostUsd?: number;
  /** Why the shadow run failed; its other fields are then empty. */
  error?: string;
}

export interface StoredShadowTurn extends ShadowTurnRecord {
  id: number;
  verdict?: ShadowVerdict;
  actionDiverged?: boolean;
  reason?: string;
}

const MS_PER_DAY = 86_400_000;

export function insertShadowTurn(db: DatabaseSync, record: ShadowTurnRecord): number {
  const result = db
    .prepare(
      'INSERT INTO shadow_turns (fn, ts, prompt, live_reply, shadow_reply, live_tools, shadow_tools, live_tokens, shadow_tokens, live_ms, shadow_ms, advisor_calls, error, '
        + 'advisor_tokens, advisor_cost_usd, live_turn_cost_usd, shadow_cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      record.fn, record.ts, record.prompt, record.liveReply, record.shadowReply, JSON.stringify(record.liveTools), JSON.stringify(record.shadowTools),
      record.liveTokens, record.shadowTokens, record.liveMs, record.shadowMs, record.advisorCalls, record.error ?? null,
      record.advisorTokens ?? 0, record.advisorCostUsd ?? 0, record.liveCostUsd ?? null, record.shadowCostUsd ?? 0,
    );
  return Number(result.lastInsertRowid);
}

/** Tokens the shadow runs used on the UTC day of `now`. */
export function shadowTokensToday(db: DatabaseSync, now: Date): number {
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const row = db.prepare('SELECT COALESCE(SUM(shadow_tokens), 0) AS n FROM shadow_turns WHERE ts >= ?').get(dayStart);
  return Number(row?.['n'] ?? 0);
}

/** Deletes turns past the retention limit; returns how many. */
export function pruneShadowTurns(db: DatabaseSync, now: Date): number {
  const cutoff = new Date(now.getTime() - SHADOW_RETENTION_DAYS * MS_PER_DAY).toISOString();
  return Number(db.prepare('DELETE FROM shadow_turns WHERE ts < ?').run(cutoff).changes);
}

function parseTools(value: unknown): ToolCall[] {
  const parsed: unknown = JSON.parse(String(value));
  return Array.isArray(parsed) ? (parsed as ToolCall[]) : [];
}

function toStored(row: Record<string, unknown>): StoredShadowTurn {
  const turn: StoredShadowTurn = {
    id: Number(row['id']),
    fn: String(row['fn']) as ShadowFunction,
    ts: String(row['ts']),
    prompt: String(row['prompt']),
    liveReply: String(row['live_reply']),
    shadowReply: String(row['shadow_reply']),
    liveTools: parseTools(row['live_tools']),
    shadowTools: parseTools(row['shadow_tools']),
    liveTokens: Number(row['live_tokens']),
    shadowTokens: Number(row['shadow_tokens']),
    liveMs: Number(row['live_ms']),
    shadowMs: Number(row['shadow_ms']),
    advisorCalls: Number(row['advisor_calls']),
    advisorTokens: Number(row['advisor_tokens'] ?? 0),
    advisorCostUsd: Number(row['advisor_cost_usd'] ?? 0),
    shadowCostUsd: Number(row['shadow_cost_usd'] ?? 0),
  };
  if (row['live_turn_cost_usd'] !== null) turn.liveCostUsd = Number(row['live_turn_cost_usd']);
  if (row['error'] !== null) turn.error = String(row['error']);
  if (row['verdict'] !== null) turn.verdict = String(row['verdict']) as ShadowVerdict;
  if (row['action_diverged'] !== null) turn.actionDiverged = Number(row['action_diverged']) === 1;
  if (row['reason'] !== null) turn.reason = String(row['reason']);
  return turn;
}

/** Shadow turns that finished without error and have no verdict yet, oldest first. */
export function unjudgedTurns(db: DatabaseSync, limit: number): StoredShadowTurn[] {
  return db.prepare('SELECT * FROM shadow_turns WHERE verdict IS NULL AND error IS NULL ORDER BY id ASC LIMIT ?').all(limit).map(toStored);
}

export function recordVerdict(db: DatabaseSync, id: number, verdict: ShadowVerdict, actionDiverged: boolean, reason: string): void {
  db.prepare('UPDATE shadow_turns SET verdict = ?, action_diverged = ?, reason = ? WHERE id = ?').run(verdict, actionDiverged ? 1 : 0, reason, id);
}

export interface ShadowSummary {
  turns: number;
  failed: number;
  better: number;
  same: number;
  worse: number;
  diverged: number;
  advisorCalls: number;
  shadowTokens: number;
}

/** Counts of the turns shadowed since `since` (an ISO time). */
export function shadowSummarySince(db: DatabaseSync, since: string): ShadowSummary {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS turns, '
        + 'COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS failed, '
        + "COALESCE(SUM(CASE WHEN verdict = 'better' THEN 1 ELSE 0 END), 0) AS better, "
        + "COALESCE(SUM(CASE WHEN verdict = 'same' THEN 1 ELSE 0 END), 0) AS same, "
        + "COALESCE(SUM(CASE WHEN verdict = 'worse' THEN 1 ELSE 0 END), 0) AS worse, "
        + 'COALESCE(SUM(CASE WHEN action_diverged = 1 THEN 1 ELSE 0 END), 0) AS diverged, '
        + 'COALESCE(SUM(advisor_calls), 0) AS advisor, COALESCE(SUM(shadow_tokens), 0) AS tokens '
        + 'FROM shadow_turns WHERE ts >= ?',
    )
    .get(since);
  const n = (key: string): number => Number(row?.[key] ?? 0);
  return {
    turns: n('turns'), failed: n('failed'), better: n('better'), same: n('same'), worse: n('worse'),
    diverged: n('diverged'), advisorCalls: n('advisor'), shadowTokens: n('tokens'),
  };
}
