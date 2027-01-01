import type { DatabaseSync } from 'node:sqlite';
import { reportSafely } from '../async.js';

export const LOOP_TRACE = 'loop';
const KEEP_SPANS_MS = 14 * 24 * 60 * 60 * 1000;
const MICROS_PER_MS = 1000;

export interface Span {
  step: string;
  startMs: number;
  endMs: number;
  cpuMs: number | undefined;
}


export interface StepTimer {
  record(span: Span): void;
  time<T>(step: string, work: () => Promise<T>, cpuMs?: () => number | undefined): Promise<T>;
}

export type Tracer = (trace: string) => StepTimer;

export function createTracer(db: DatabaseSync, now: () => number, onError: (error: unknown) => void): Tracer {
  return (trace) => {
    const record = (span: Span): void => {
      try {
        db.prepare('INSERT INTO trace_spans (trace, step, start_ms, end_ms, cpu_ms) VALUES (?, ?, ?, ?, ?)').run(trace, span.step, span.startMs, span.endMs, span.cpuMs ?? null);
        db.prepare('DELETE FROM trace_spans WHERE end_ms < ?').run(now() - KEEP_SPANS_MS);
      } catch (error) {
        reportSafely(onError, error);
      }
    };
    return {
      record,
      time: async (step, work, cpuMs) => {
        const startMs = now();
        try {
          return await work();
        } finally {
          record({ step, startMs, endMs: now(), cpuMs: cpuMs?.() });
        }
      },
    };
  };
}

export const UNTRACED: StepTimer = { record: () => undefined, time: (_step, work) => work() };

export function ownCpu(): () => number {
  const before = process.cpuUsage();
  return () => {
    const { user, system } = process.cpuUsage(before);
    return (user + system) / MICROS_PER_MS;
  };
}

export function spansOf(db: DatabaseSync, trace: string, sinceMs = 0): Span[] {
  return db.prepare('SELECT step, start_ms, end_ms, cpu_ms FROM trace_spans WHERE trace = ? AND end_ms >= ? ORDER BY start_ms, id').all(trace, sinceMs).map((row) => ({
    step: String(row['step']),
    startMs: Number(row['start_ms']),
    endMs: Number(row['end_ms']),
    cpuMs: row['cpu_ms'] === null ? undefined : Number(row['cpu_ms']),
  }));
}
