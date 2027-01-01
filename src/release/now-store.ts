import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { errorMessage } from '../errors.js';

export interface ReleaseNowRequest {
  requestedAt: string;
  ref: string;
  status: string | undefined;
  urgent: UrgentState | undefined;
}

const UNSURE_COMMAND = z.object({ text: z.string(), tooLong: z.boolean() });
const STOP_CANDIDATE = z.object({
  runId: z.string(), ticket: z.string(), finishesFirst: z.string().optional(), notKnownSafe: z.array(UNSURE_COMMAND),
});
const URGENT_STATE = z.object({ listed: z.array(STOP_CANDIDATE).optional(), confirmed: z.array(STOP_CANDIDATE) });

export type UrgentState = z.output<typeof URGENT_STATE>;

function parseJson(text: string, ctx: z.RefinementCtx): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: `saved urgent state is not JSON: ${errorMessage(error)}` });
    return z.NEVER;
  }
}

const SAVED_URGENT = z.string().transform(parseJson).pipe(URGENT_STATE);

function urgentStateOf(stored: unknown): UrgentState | undefined {
  if (typeof stored !== 'string') return undefined;
  const parsed = SAVED_URGENT.safeParse(stored);
  return parsed.success ? parsed.data : { confirmed: [] };
}

export function readReleaseNow(db: DatabaseSync): ReleaseNowRequest | undefined {
  const raw = db.prepare('SELECT requested_at, ref, status, urgent FROM release_now WHERE id = 1').get();
  if (raw === undefined) return undefined;
  const status = raw['status'];
  return { requestedAt: String(raw['requested_at']), ref: String(raw['ref']), status: typeof status === 'string' ? status : undefined, urgent: urgentStateOf(raw['urgent']) };
}

export function startReleaseNow(db: DatabaseSync, requestedAt: string, ref: string): void {
  db.prepare(
    'INSERT INTO release_now (id, requested_at, ref, status) VALUES (1, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET requested_at = excluded.requested_at, ref = excluded.ref, status = NULL, urgent = NULL',
  ).run(requestedAt, ref);
}

export function setReleaseNowStatus(db: DatabaseSync, ref: string, status: string): void {
  db.prepare('UPDATE release_now SET status = ? WHERE id = 1 AND ref = ?').run(status, ref);
}

export function setReleaseNowUrgent(db: DatabaseSync, urgent: UrgentState | undefined): void {
  db.prepare('UPDATE release_now SET urgent = ? WHERE id = 1').run(urgent === undefined ? null : JSON.stringify(urgent));
}

export function endReleaseNow(db: DatabaseSync, ref: string): void {
  db.prepare('DELETE FROM release_now WHERE id = 1 AND ref = ?').run(ref);
}
