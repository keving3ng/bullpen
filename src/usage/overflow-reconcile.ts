import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { parseStreamLine } from '../coordinator/stream.js';
import { transcriptPathFor } from '../audit/transcripts.js';
import type { Redactor } from '../store/redact.js';
import { appendEvent } from '../store/events.js';
import { AttemptUsageMeter } from './token-cost.js';

const ACTOR = 'bullpen';
/** `overflow_run` events from before this are never touched: a month is at most 31 days. */
const LOOKBACK_DAYS = 40;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface RunRow {
  id: string;
}

interface ChargeRow {
  payload: string;
}

/** The cost of the visible token usage in a run's transcript, or undefined when it holds none. */
export function estimateTranscriptCostUsd(transcript: string): number | undefined {
  const meter = new AttemptUsageMeter();
  for (const line of transcript.split('\n')) {
    if (line === '') continue;
    const usage = parseStreamLine(line).assistantUsage;
    if (usage !== undefined) meter.observe(usage);
  }
  return meter.estimateUsd();
}

function latestCharge(db: DatabaseSync, runId: string): Record<string, unknown> | undefined {
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'overflow_run' AND json_extract(payload, '$.runId') = ? ORDER BY id DESC LIMIT 1").all(runId) as unknown as ChargeRow[];
  const first = rows[0];
  return first === undefined ? undefined : (JSON.parse(first.payload) as Record<string, unknown>);
}

/**
 * BULLPEN-172: runs charged before the fix paid their whole $10 grant when killed or stopped without a result line.
 * For each such run with a transcript, logs a corrected final `overflow_run` charge priced from its token usage.
 * Never raises a charge, and runs again as a no-op: a corrected charge carries `reconciled: true`.
 * Returns how many runs it corrected.
 */
export function reconcileUnreportedOverflowCharges(db: DatabaseSync, redactor: Redactor, transcriptsDir: string, now: Date): number {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * MS_PER_DAY).toISOString();
  const runs = db
    .prepare("SELECT id FROM runs WHERE cost_usd IS NULL AND cost_complete = 0 AND started_at >= ? AND ended_at IS NOT NULL")
    .all(since) as unknown as RunRow[];
  let corrected = 0;
  for (const run of runs) {
    const charge = latestCharge(db, run.id);
    if (charge === undefined || charge['reserved'] === true || charge['reconciled'] === true) continue;
    const logged = charge['costUsd'];
    if (typeof logged !== 'number') continue;
    const path = transcriptPathFor(transcriptsDir, run.id);
    if (!existsSync(path)) continue;
    const estimate = estimateTranscriptCostUsd(readFileSync(path, 'utf8'));
    if (estimate === undefined || estimate >= logged) continue;
    appendEvent(db, redactor, { actor: ACTOR, kind: 'overflow_run', payload: { runId: run.id, provider: charge['provider'], costUsd: estimate, reconciled: true } });
    corrected += 1;
  }
  return corrected;
}
