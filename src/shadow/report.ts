// BULLPEN-129: the eval report on shadowed turns: Opus (live) against Haiku with the Opus advisor (candidate), on the
// same real prompts. Quality is the nightly blind judge's verdict; cost is the SDK's list-price figure per turn.
import type { DatabaseSync } from 'node:sqlite';

export interface ShadowReport {
  since: string;
  turns: number;
  failed: number;
  judged: number;
  better: number;
  same: number;
  worse: number;
  /** Turns where the two sides would have taken a different action (tool calls). */
  actedDifferently: number;
  /** Share of successful candidate turns that consulted the advisor at least once, and calls per successful turn. */
  advisorTurnRate: number;
  advisorCallsPerTurn: number;
  /** Successful turns whose live cost is known: the costs below are means over these only, so both sides cover the same turns. */
  pricedTurns: number;
  /** Mean list-price cost per turn in US dollars; the candidate's includes its advisor, also shown on its own. */
  liveCostPerTurn: number;
  candidateCostPerTurn: number;
  advisorCostPerTurn: number;
  /** Median and 90th-percentile wall-clock time of a turn, in ms. */
  liveMs: { p50: number; p90: number };
  candidateMs: { p50: number; p90: number };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

function spread(values: number[]): { p50: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) };
}

function mean(rows: Array<Record<string, unknown>>, key: string): number {
  return rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + Number(row[key] ?? 0), 0) / rows.length;
}

/** The report over every shadowed turn since `since` (an ISO time); the store keeps 30 days. */
export function shadowReport(db: DatabaseSync, since: string): ShadowReport {
  const rows = db.prepare(
    'SELECT error, verdict, action_diverged, advisor_calls, live_turn_cost_usd, shadow_cost_usd, advisor_cost_usd, live_ms, shadow_ms '
      + 'FROM shadow_turns WHERE ts >= ?',
  ).all(since);
  const ok = rows.filter((row) => row['error'] === null);
  const count = (predicate: (row: Record<string, unknown>) => boolean): number => ok.filter(predicate).length;
  const priced = ok.filter((row) => row['live_turn_cost_usd'] !== null);
  const better = count((row) => row['verdict'] === 'better');
  const same = count((row) => row['verdict'] === 'same');
  const worse = count((row) => row['verdict'] === 'worse');
  return {
    since, turns: rows.length, failed: rows.length - ok.length, judged: better + same + worse, better, same, worse,
    actedDifferently: count((row) => Number(row['action_diverged']) === 1),
    advisorTurnRate: ok.length === 0 ? 0 : count((row) => Number(row['advisor_calls']) > 0) / ok.length,
    advisorCallsPerTurn: mean(ok, 'advisor_calls'),
    pricedTurns: priced.length,
    liveCostPerTurn: mean(priced, 'live_turn_cost_usd'), candidateCostPerTurn: mean(priced, 'shadow_cost_usd'), advisorCostPerTurn: mean(priced, 'advisor_cost_usd'),
    liveMs: spread(ok.map((row) => Number(row['live_ms']))), candidateMs: spread(ok.map((row) => Number(row['shadow_ms']))),
  };
}
