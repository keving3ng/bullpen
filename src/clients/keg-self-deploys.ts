/**
 * Keg's list of bullpen self-deploys, as the morning brief reads it with the minter token (Task B5).
 * Rows carry no secrets. Fields Keg does not send read as null, so an older Keg still yields rows.
 */

import { isRecord } from '../errors.js';

/** Bullpen's self-deploy list (keg-self-deploy-contract.md §3): `{"items": [...]}`, newest first. */
export const SELF_DEPLOYS_LIST_PATH = '/api/services/bullpen/self-deploys';
/** More than a day's worth: Keg allows at most 20 self-deploy requests per rolling 24 h. */
export const SELF_DEPLOYS_LIST_LIMIT = 50;

export interface KegSelfDeployRow {
  id: string;
  state: string;
  ticket: string | null;
  commitSha: string | null;
  /** Epoch ms when Keg accepted it. */
  createdAtMs: number;
  releaseId: string | null;
  /** The health watch's result (`passed`, `failed`, ...), when Keg reported one. */
  watchResult: string | null;
  /** `routine`, `large`, `dependency`, `protected`, ... */
  classification: string | null;
  /** Kevin approved it in keg-stamper. */
  approved: boolean;
  files: number | null;
  lines: number | null;
}

type JsonRecord = Record<string, unknown>;

const CLASS_KEYS: readonly string[] = ['class', 'kind', 'level', 'classification'];
const FILES_KEYS: readonly string[] = ['files', 'files_changed', 'changed_files'];
const LINES_KEYS: readonly string[] = ['lines', 'lines_changed', 'changed_lines'];
const STAT_KEYS: readonly string[] = ['diff_stat', 'diffstat', 'stats'];
const APPROVED_STATE = 'approved';

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function firstString(record: JsonRecord, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = stringOrNull(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function firstCount(records: JsonRecord[], keys: readonly string[]): number | null {
  for (const record of records) {
    const value = firstCountIn(record, keys);
    if (value !== null) return value;
  }
  return null;
}

function firstCountIn(record: JsonRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  }
  return null;
}

function timeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function classificationOf(raw: unknown): string | null {
  if (typeof raw === 'string') return stringOrNull(raw);
  return isRecord(raw) ? firstString(raw, CLASS_KEYS) : null;
}

function approvedOf(entry: JsonRecord): boolean {
  const approval = entry['approval'];
  if (isRecord(approval) && approval['state'] === APPROVED_STATE) return true;
  return stringOrNull(entry['approved_by']) !== null || entry['approved_at'] !== undefined && entry['approved_at'] !== null;
}

/** Where a diff stat may sit: the entry itself, its classification object, or a stat object. */
function statRecords(entry: JsonRecord): JsonRecord[] {
  const records: JsonRecord[] = [entry];
  const classification = entry['classification'];
  if (isRecord(classification)) records.push(classification);
  for (const key of STAT_KEYS) {
    const stat = entry[key];
    if (isRecord(stat)) records.push(stat);
  }
  return records;
}

function rowOf(entry: unknown): KegSelfDeployRow | undefined {
  if (!isRecord(entry)) return undefined;
  const id = stringOrNull(entry['id']) ?? stringOrNull(entry['self_deploy_id']);
  const state = stringOrNull(entry['state']);
  const createdAtMs = timeMs(entry['created_at']);
  if (id === null || state === null || createdAtMs === null) return undefined;
  const watch = entry['watch'];
  const stats = statRecords(entry);
  return {
    id,
    state,
    ticket: stringOrNull(entry['workbench_task_id']),
    commitSha: stringOrNull(entry['commit_sha']),
    createdAtMs,
    releaseId: stringOrNull(entry['release_id']),
    watchResult: isRecord(watch) ? stringOrNull(watch['result']) : null,
    classification: classificationOf(entry['classification']),
    approved: approvedOf(entry),
    files: firstCount(stats, FILES_KEYS),
    lines: firstCount(stats, LINES_KEYS),
  };
}

/** The rows created at or after `sinceMs`; malformed entries and entries without a time are dropped. */
export function parseSelfDeployList(payload: unknown, sinceMs: number): KegSelfDeployRow[] | undefined {
  const items = isRecord(payload) ? payload['items'] : undefined;
  if (!Array.isArray(items)) return undefined;
  const rows: KegSelfDeployRow[] = [];
  for (const entry of items) {
    const row = rowOf(entry);
    if (row !== undefined && row.createdAtMs >= sinceMs) rows.push(row);
  }
  return rows;
}
