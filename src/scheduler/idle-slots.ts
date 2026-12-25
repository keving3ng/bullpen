import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const IDLE_SLOT_METRIC = 'bullpen_idle_slot_hours';
const HEARTBEATS_HELD = 3;
const MS_PER_MINUTE = 60_000;

export function idleHoldMs(heartbeatMinutes: number): number {
  return HEARTBEATS_HELD * heartbeatMinutes * MS_PER_MINUTE;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MIN_MEASURED_HOURS = 20;
const ROUNDING = 100;
const BEATS = "SELECT ts, payload FROM events WHERE kind = 'heartbeat' AND actor = 'heartbeat' AND ts >= ? AND ts < ? "
  + "AND json_extract(payload, '$.waiting') IS NOT NULL ORDER BY ts";
const RUNS = 'SELECT started_at, ended_at FROM runs WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)';

export interface IdleSlotRow {
  metric: typeof IDLE_SLOT_METRIC;
  day: string;
  value: number | null;
  detail: { measured_hours: number; hours_by_reason: Record<string, number> };
}

interface Beat {
  at: number;
  ceiling: number;
  waiting: Array<[string, number]>;
}

interface Span {
  from: number;
  to: number;
}

interface Tally {
  idleMs: number;
  measuredMs: number;
  byReasonMs: Map<string, number>;
}

function toBeat(row: Record<string, unknown>): Beat {
  const payload = JSON.parse(String(row['payload'])) as { runCeiling: number; waiting: Record<string, number> };
  return { at: Date.parse(String(row['ts'])), ceiling: payload.runCeiling, waiting: Object.entries(payload.waiting) };
}

function toSpan(row: Record<string, unknown>): Span {
  const ended = row['ended_at'];
  return { from: Date.parse(String(row['started_at'])), to: typeof ended === 'string' ? Date.parse(ended) : Number.POSITIVE_INFINITY };
}

function addSegment(tally: Tally, beat: Beat, runs: Span[], segment: Span): void {
  const length = segment.to - segment.from;
  tally.measuredMs += length;
  const active = runs.filter((run) => run.from <= segment.from && run.to > segment.from).length;
  const startedSince = runs.filter((run) => run.from > beat.at && run.from <= segment.from).length;
  const queued = beat.waiting.reduce((sum, [, count]) => sum + count, 0);
  const idle = Math.min(Math.max(0, beat.ceiling - active), Math.max(0, queued - startedSince));
  if (idle === 0) return;
  tally.idleMs += idle * length;
  for (const [reason, count] of beat.waiting) {
    tally.byReasonMs.set(reason, (tally.byReasonMs.get(reason) ?? 0) + (idle * length * count) / queued);
  }
}

function addBeat(tally: Tally, beat: Beat, runs: Span[], window: Span): void {
  const changes = runs.flatMap((run) => [run.from, run.to]).filter((at) => at > window.from && at < window.to);
  const points = [window.from, ...changes.sort((a, b) => a - b), window.to];
  for (const [index, from] of points.slice(0, -1).entries()) {
    addSegment(tally, beat, runs, { from, to: points[index + 1] ?? window.to });
  }
}

function hours(ms: number): number {
  return Math.round((ms / MS_PER_HOUR) * ROUNDING) / ROUNDING;
}

export function idleSlotRow(db: DatabaseSync, day: string, now: Date, maxHoldMs: number): IdleSlotRow {
  const start = Date.parse(`${day}T00:00:00Z`);
  const end = Math.min(start + MS_PER_DAY, now.getTime());
  const since = new Date(start - maxHoldMs).toISOString();
  const beats = db.prepare(BEATS).all(since, new Date(end).toISOString()).map(toBeat);
  const runs = db.prepare(RUNS).all(new Date(end).toISOString(), since).map(toSpan);
  const tally: Tally = { idleMs: 0, measuredMs: 0, byReasonMs: new Map() };
  for (const [index, beat] of beats.entries()) {
    const to = Math.min(beats[index + 1]?.at ?? end, beat.at + maxHoldMs, end);
    const from = Math.max(beat.at, start);
    if (to > from) addBeat(tally, beat, runs, { from, to });
  }
  const measured = hours(tally.measuredMs);
  return {
    metric: IDLE_SLOT_METRIC,
    day,
    value: measured >= MIN_MEASURED_HOURS ? hours(tally.idleMs) : null,
    detail: { measured_hours: measured, hours_by_reason: Object.fromEntries([...tally.byReasonMs].map(([reason, ms]) => [reason, hours(ms)])) },
  };
}

export interface IdleSlotReporterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  maxHoldMs: number;
  post: (rows: IdleSlotRow[]) => Promise<void>;
}

export function createIdleSlotReporter(deps: IdleSlotReporterDeps): () => Promise<void> {
  return async () => {
    try {
      const now = deps.now();
      const days = [new Date(now.getTime() - MS_PER_DAY), now].map((at) => at.toISOString().slice(0, 'YYYY-MM-DD'.length));
      await deps.post(days.map((day) => idleSlotRow(deps.db, day, now, deps.maxHoldMs)));
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', payload: { stage: 'idle_slot_report', message: errorMessage(error) } });
    }
  };
}
