import type { DatabaseSync } from 'node:sqlite';

export interface AgentRunRow {
  id: string;
  imageDigest: string;
  launcherId: string | undefined;
  target: string | undefined;
  containerTokenHash: string | undefined;
  tokenHash: string | undefined;
  ackedThrough: number;
  exited: boolean;
  stopRequested: boolean;
  lostReason: string | undefined;
}

export interface StoredAgentRecord {
  seq: number;
  json: string;
}

const COLUMNS = 'id, image_digest, launcher_id, launcher_target, container_token_hash, token_hash, acked_through, exited, stop_requested, lost_reason';

function optionalText(value: unknown): string | undefined {
  return value === null ? undefined : String(value);
}

function rowOf(row: Record<string, unknown>): AgentRunRow {
  return {
    id: String(row['id']),
    imageDigest: String(row['image_digest']),
    launcherId: optionalText(row['launcher_id']),
    target: optionalText(row['launcher_target']),
    containerTokenHash: optionalText(row['container_token_hash']),
    tokenHash: optionalText(row['token_hash']),
    ackedThrough: Number(row['acked_through']),
    exited: Number(row['exited']) === 1,
    stopRequested: Number(row['stop_requested']) === 1,
    lostReason: optionalText(row['lost_reason']),
  };
}

export function insertAgentRun(db: DatabaseSync, id: string, imageDigest: string, now: Date): void {
  db.prepare('INSERT INTO agent_runs (id, image_digest, queued_at) VALUES (?, ?, ?)').run(id, imageDigest, now.toISOString());
}

export function saveAgentRunTarget(db: DatabaseSync, id: string, target: string): void {
  db.prepare('UPDATE agent_runs SET launcher_target = ? WHERE id = ?').run(target, id);
}

export function saveAgentRunTakesCommits(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE agent_runs SET takes_commits = 1 WHERE id = ?').run(id);
}

export function agentRunTakesCommits(db: DatabaseSync, id: string): boolean {
  return db.prepare('SELECT takes_commits FROM agent_runs WHERE id = ?').get(id)?.['takes_commits'] === 1;
}

export function findAgentRun(db: DatabaseSync, id: string): AgentRunRow | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM agent_runs WHERE id = ?`).get(id);
  return row === undefined ? undefined : rowOf(row);
}

export interface Claimant {
  launcherId: string;
  target: string | undefined;
}

export function findClaimableAgentRun(db: DatabaseSync, { launcherId, target }: Claimant, activeRunIds: readonly string[]): AgentRunRow | undefined {
  const unstarted = db
    .prepare(`SELECT ${COLUMNS} FROM agent_runs WHERE launcher_id = ? AND token_hash IS NULL AND lost_reason IS NULL ORDER BY rowid`)
    .all(launcherId)
    .map(rowOf)
    .find((run) => !activeRunIds.includes(run.id));
  if (unstarted !== undefined) return unstarted;
  const queued = db
    .prepare(`SELECT ${COLUMNS} FROM agent_runs WHERE launcher_id IS NULL AND launcher_target IS ? AND lost_reason IS NULL ORDER BY rowid LIMIT 1`)
    .get(target ?? null);
  return queued === undefined ? undefined : rowOf(queued);
}

export function listUnexitedStartedRunIds(db: DatabaseSync, launcherId: string): string[] {
  return db
    .prepare('SELECT id FROM agent_runs WHERE launcher_id = ? AND token_hash IS NOT NULL AND exited = 0 AND lost_reason IS NULL')
    .all(launcherId)
    .map((row) => String(row['id']));
}

export function countActiveAgentRunsOfTarget(db: DatabaseSync, target: string): number {
  return Number(db.prepare('SELECT COUNT(*) AS active FROM agent_runs WHERE launcher_target = ? AND exited = 0 AND lost_reason IS NULL').get(target)?.['active'] ?? 0);
}

export function countRunningRunsOfTarget(db: DatabaseSync, target: string): number {
  return Number(db.prepare("SELECT COUNT(*) AS active FROM runs WHERE launcher_target = ? AND status = 'running'").get(target)?.['active'] ?? 0);
}

export function listUnconfirmedAgentRunIds(db: DatabaseSync): string[] {
  return db
    .prepare('SELECT id FROM agent_runs WHERE token_hash IS NOT NULL AND exited = 0 AND lost_reason IS NULL')
    .all()
    .map((row) => String(row['id']));
}

const UNCONFIRMED = 'g.token_hash IS NOT NULL AND g.exited = 0 AND g.lost_reason IS NULL';
const ATTEMPT_AGENT_RUNS = 'FROM run_attempts a JOIN runs r ON r.id = a.run_id JOIN agent_runs g ON g.id = a.agent_run_id';

export function findUnconfirmedAgentRunOfTicket(db: DatabaseSync, ticket: string): string | undefined {
  return optionalText(db.prepare(`SELECT g.id AS id ${ATTEMPT_AGENT_RUNS} WHERE r.ticket = ? AND ${UNCONFIRMED}`).get(ticket)?.['id'] ?? null);
}

export function findUnconfirmedAgentRunOfRun(db: DatabaseSync, runId: string): string | undefined {
  return optionalText(db.prepare(`SELECT g.id AS id ${ATTEMPT_AGENT_RUNS} WHERE r.id = ? AND ${UNCONFIRMED}`).get(runId)?.['id'] ?? null);
}

export function findLastAgentRunOfRun(db: DatabaseSync, runId: string): AgentRunRow | undefined {
  const last = db.prepare('SELECT agent_run_id FROM run_attempts WHERE run_id = ? ORDER BY attempt DESC LIMIT 1').get(runId);
  const id = optionalText(last?.['agent_run_id'] ?? null);
  return id === undefined ? undefined : findAgentRun(db, id);
}

export function findAgentExitJson(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT record FROM agent_run_records WHERE run_id = ? AND json_extract(record, '$.kind') = 'exit' ORDER BY seq LIMIT 1").get(id);
  return optionalText(row?.['record'] ?? null);
}

export interface AgentRunStart {
  started: boolean;
  lostReason: string | undefined;
  queuedAt: string;
}

export function listRecentAgentRunStarts(db: DatabaseSync, limit: number, target?: string): AgentRunStart[] {
  return db
    .prepare('SELECT token_hash, lost_reason, queued_at FROM agent_runs WHERE launcher_target IS ? ORDER BY rowid DESC LIMIT ?')
    .all(target ?? null, limit)
    .map((row) => ({ started: row['token_hash'] !== null, lostReason: optionalText(row['lost_reason']), queuedAt: String(row['queued_at']) }));
}

export function deleteAgentRecordsBefore(db: DatabaseSync, before: Date): void {
  db.prepare('DELETE FROM agent_run_records WHERE received_at < ? AND run_id IN (SELECT id FROM agent_runs WHERE exited = 1 OR lost_reason IS NOT NULL)').run(before.toISOString());
}

export function assignAgentRun(db: DatabaseSync, id: string, launcherId: string, containerTokenHash: string): void {
  db.prepare('UPDATE agent_runs SET launcher_id = ?, container_token_hash = ? WHERE id = ?').run(launcherId, containerTokenHash, id);
}

export function saveAgentRunImage(db: DatabaseSync, id: string, imageDigest: string): void {
  db.prepare('UPDATE agent_runs SET image_digest = ? WHERE id = ?').run(imageDigest, id);
}

export function startAgentRun(db: DatabaseSync, id: string, tokenHash: string): void {
  db.prepare('UPDATE agent_runs SET token_hash = ? WHERE id = ?').run(tokenHash, id);
}

export function recordUnstartedAgentRunsLost(db: DatabaseSync, reason: string): void {
  db.prepare('UPDATE agent_runs SET lost_reason = ? WHERE token_hash IS NULL AND lost_reason IS NULL').run(reason);
}

export function requestAgentRunStop(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE agent_runs SET stop_requested = 1 WHERE id = ?').run(id);
}

export function recordAgentRunLost(db: DatabaseSync, id: string, reason: string): void {
  db.prepare('UPDATE agent_runs SET lost_reason = ? WHERE id = ? AND lost_reason IS NULL AND exited = 0').run(reason, id);
}

export function recordSilentAgentRunsLost(db: DatabaseSync, target: string, silentSince: Date, reason: string): void {
  db.prepare(
    'UPDATE agent_runs SET lost_reason = ? WHERE launcher_target = ? AND exited = 0 AND lost_reason IS NULL AND COALESCE((SELECT MAX(received_at) FROM agent_run_records WHERE run_id = agent_runs.id), queued_at) < ?',
  ).run(reason, target, silentSince.toISOString());
}

export interface ReceivedRecords {
  records: readonly StoredAgentRecord[];
  ackedThrough: number;
  exited: boolean;
  receivedAt: Date;
}

export function saveAgentRecords(db: DatabaseSync, id: string, { records, ackedThrough, exited, receivedAt }: ReceivedRecords): void {
  const insert = db.prepare('INSERT INTO agent_run_records (run_id, seq, record, received_at) VALUES (?, ?, ?, ?)');
  for (const record of records) insert.run(id, record.seq, record.json, receivedAt.toISOString());
  db.prepare('UPDATE agent_runs SET acked_through = ?, exited = MAX(exited, ?) WHERE id = ?').run(ackedThrough, exited ? 1 : 0, id);
}

export function listAgentRecordJson(db: DatabaseSync, id: string, afterSeq = 0): string[] {
  return db
    .prepare('SELECT record FROM agent_run_records WHERE run_id = ? AND seq > ? ORDER BY seq')
    .all(id, afterSeq)
    .map((row) => String(row['record']));
}

export function listStoredAgentRecords(db: DatabaseSync, id: string): Array<StoredAgentRecord & { receivedAt: string | undefined }> {
  return db
    .prepare('SELECT seq, record, received_at FROM agent_run_records WHERE run_id = ? ORDER BY seq')
    .all(id)
    .map((row) => ({ seq: Number(row['seq']), json: String(row['record']), receivedAt: optionalText(row['received_at']) }));
}

export function readThroughOf(db: DatabaseSync, id: string): number {
  return Number(db.prepare('SELECT read_through FROM agent_runs WHERE id = ?').get(id)?.['read_through'] ?? 0);
}

export function saveReadThrough(db: DatabaseSync, id: string, seq: number): void {
  db.prepare('UPDATE agent_runs SET read_through = ? WHERE id = ?').run(seq, id);
}
