import type { HeartbeatChange, HeartbeatSnapshot } from './heartbeat.js';

export const WAKE_BATCH_MS = 10 * 60_000;

const CAN_WAIT: ReadonlySet<HeartbeatChange['kind']> = new Set(['newly_ended_bad', 'ready_changed', 'docs_gap', 'auto_started']);

function isUrgent(change: HeartbeatChange, snapshot: HeartbeatSnapshot): boolean {
  if (!CAN_WAIT.has(change.kind)) return true;
  if (change.kind === 'newly_ended_bad') return snapshot.endedBad.some((run) => run.runId === change.ref && run.status !== 'blocked');
  if (change.kind !== 'ready_changed') return false;
  return snapshot.ready.some((candidate) => candidate.priority === 0 && `${candidate.project}:${candidate.ticket}` === change.ref);
}

export function withPendingChanges(
  fresh: readonly HeartbeatChange[], pending: readonly HeartbeatChange[], snapshot: HeartbeatSnapshot,
): { changes: HeartbeatChange[]; snapshot: HeartbeatSnapshot } {
  const ready = new Set(snapshot.ready.map((candidate) => `${candidate.project}:${candidate.ticket}`));
  const seen = new Set(fresh.map((change) => `${change.kind} ${change.ref}`));
  const carried = pending.filter((change) => !seen.has(`${change.kind} ${change.ref}`) && (change.kind !== 'ready_changed' || ready.has(change.ref)));
  const gaps = carried.filter((change) => change.kind === 'docs_gap').map((change) => change.ref);
  const docsGaps = [...new Set([...gaps, ...(snapshot.docsGaps ?? [])])];
  return { changes: [...carried, ...fresh], snapshot: gaps.length === 0 ? snapshot : { ...snapshot, docsGaps } };
}

export function canJoinNextWake(changes: readonly HeartbeatChange[], snapshot: HeartbeatSnapshot, previous: { lastWakeAt?: string; wakeOwed?: boolean } | undefined, now: Date): boolean {
  const lastWakeAt = previous?.lastWakeAt;
  if (lastWakeAt === undefined || (changes.length === 0 && previous?.wakeOwed !== true)) return false;
  if (now.getTime() - Date.parse(lastWakeAt) >= WAKE_BATCH_MS) return false;
  return !changes.some((change) => isUrgent(change, snapshot));
}
