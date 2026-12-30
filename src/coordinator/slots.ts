import type { DatabaseSync } from 'node:sqlite';
import { slotUidsFrom } from '../config.js';
import { AWAITING_DEPLOY_STATUS } from '../store/runs.js';

export function heldSlotUids(db: DatabaseSync): number[] {
  const rows = db.prepare("SELECT slot_uid FROM runs WHERE status IN ('running', ?) AND slot_uid IS NOT NULL").all(AWAITING_DEPLOY_STATUS);
  return rows.map((row) => Number(row['slot_uid']));
}

export function lowestFreeSlotUid(base: number, held: ReadonlySet<number>): number | undefined {
  return slotUidsFrom(base).find((uid) => !held.has(uid));
}

export function slotUidOfRun(db: DatabaseSync, runId: string): number | undefined {
  const uid = db.prepare('SELECT slot_uid FROM runs WHERE id = ?').get(runId)?.['slot_uid'];
  return typeof uid === 'number' ? uid : undefined;
}

export function shareOwnFilesCommand(dirs: readonly string[], uid: number): string[] {
  return ['find', ...dirs, '-user', String(uid), '(', '-type', 'd', '-exec', 'chmod', 'g+rwxs', '{}', '+', '-o', '-type', 'f', '-exec', 'chmod', 'g+rw', '{}', '+', ')'];
}
