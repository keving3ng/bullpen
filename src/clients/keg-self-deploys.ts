import { servedUpTo } from './bounded.js';
import type { Bounded } from './bounded.js';
import { isRecord } from '../errors.js';

export const SELF_DEPLOYS_LIST_PATH = '/api/services/bullpen/self-deploys';
export const SELF_DEPLOYS_LIST_LIMIT = 50;

export interface KegSelfDeployRow {
  id: string;
  state: string;
  ticket: string | null;
  commitSha: string | null;
  createdAtMs: number;
  releaseId: string | null;
  watchResult: string | null;
  classification: string | null;
  approved: boolean;
  files: number | null;
  lines: number | null;
  description?: string | null;
}

export interface QuietRestart {
  id: number;
  service: string;
  atMs: number;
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
    ...('description' in entry ? { description: stringOrNull(entry['description']) } : {}),
  };
}

export function parseSelfDeployList(payload: unknown, sinceMs: number): Bounded<KegSelfDeployRow> | undefined {
  const items = isRecord(payload) ? payload['items'] : undefined;
  if (!Array.isArray(items)) return undefined;
  const listed = items.map(rowOf).filter((row) => row !== undefined);
  const rows = listed.filter((row) => row.createdAtMs >= sinceMs);
  const { cutAt } = servedUpTo(items, SELF_DEPLOYS_LIST_LIMIT);
  const reachesBack = rows.length < listed.length;
  return cutAt === undefined || reachesBack ? { items: rows } : { items: rows, cutAt };
}

function quietRestartOf(entry: unknown): QuietRestart | undefined {
  if (!isRecord(entry)) return undefined;
  const service = stringOrNull(entry['service']);
  const atMs = timeMs(entry['at']);
  const id = firstCountIn(entry, ['id']);
  return id === null || service === null || atMs === null ? undefined : { id, service, atMs };
}

export function parseQuietRestarts(payload: unknown): QuietRestart[] {
  const restarts = isRecord(payload) ? payload['quiet_restarts'] : undefined;
  if (!Array.isArray(restarts)) return [];
  return restarts.map(quietRestartOf).filter((restart) => restart !== undefined);
}
