import type { DatabaseSync } from 'node:sqlite';
import type { ReleaseNotes } from '../selfdeploy/plain-notes.js';
import { ReleaseReviewSchema } from '../selfdeploy/review-record.js';
import type { ReleaseReview } from '../selfdeploy/review-record.js';

export const CREDENTIAL_TTL_SECONDS = 7200;

export type OpenReleaseState = 'preparing' | 'submitted';
export type EndedReleaseState = 'succeeded' | 'failed' | 'deferred' | 'abandoned';

export interface ReleaseRow {
  id: string;
  startedAt: string;
  head: string;
  candidateOf: string | undefined;
  tickets: string[];
  anchor: string;
  closable: string[];
  untrusted: string[];
  reverted: string[] | undefined;
  commits: string[];
  closeAttempts: number;
  recordAttempts: number;
  state: OpenReleaseState | EndedReleaseState;
  selfDeployId: string | undefined;
  credentialId: string | undefined;
  notes: ReleaseNotes | undefined;
  reviewedFiles: string[] | undefined;
  review: ReleaseReview | undefined;
  reason?: string | undefined;
}

export interface NewRelease {
  id: string;
  startedAt: string;
  head: string;
  tickets: readonly string[];
  anchor: string;
  closable: readonly string[];
  untrusted: readonly string[];
  reverted?: readonly string[];
  commits?: readonly string[];
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function idList(raw: unknown): string[] {
  const parsed: unknown = JSON.parse(String(raw ?? '[]'));
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

function notesOf(raw: unknown): ReleaseNotes | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { changes, together, looserRule } = parsed as Record<string, unknown>;
  if (!Array.isArray(changes)) return undefined;
  return { changes: changes.map(String), ...(typeof together === 'string' ? { together } : {}), ...(typeof looserRule === 'string' ? { looserRule } : {}) };
}

function reviewOf(raw: unknown): ReleaseReview | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const parsed = ReleaseReviewSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return undefined;
  return parsed.data.reason === undefined ? { clean: parsed.data.clean } : { clean: parsed.data.clean, reason: parsed.data.reason };
}

function rowOf(raw: Record<string, unknown>): ReleaseRow {
  return {
    id: String(raw['id']),
    startedAt: String(raw['started_at']),
    head: String(raw['head']),
    candidateOf: optionalText(raw['candidate_of']),
    tickets: idList(raw['tickets']),
    anchor: String(raw['anchor']),
    closable: idList(raw['closable']),
    untrusted: idList(raw['untrusted']),
    reverted: raw['reverted'] === null || raw['reverted'] === undefined ? undefined : idList(raw['reverted']),
    commits: idList(raw['shipped_commits'] ?? '[]'),
    closeAttempts: Number(raw['close_attempts'] ?? 0),
    recordAttempts: Number(raw['record_attempts'] ?? 0),
    state: String(raw['state']) as ReleaseRow['state'],
    selfDeployId: optionalText(raw['self_deploy_id']),
    credentialId: optionalText(raw['credential_id']),
    notes: notesOf(raw['notes']),
    review: reviewOf(raw['review']),
    reason: optionalText(raw['reason']),
    reviewedFiles: raw['reviewed_files'] === null || raw['reviewed_files'] === undefined ? undefined : idList(raw['reviewed_files']),
  };
}

export function openRelease(db: DatabaseSync): ReleaseRow | undefined {
  const raw = db.prepare("SELECT * FROM self_releases WHERE state IN ('preparing', 'submitted') ORDER BY started_at DESC LIMIT 1").get();
  return raw === undefined ? undefined : rowOf(raw);
}

export function finishedReleaseIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT id FROM self_releases WHERE state IN ('succeeded', 'failed', 'abandoned')").all();
  return new Set(rows.map((raw) => String(raw['id'])));
}

export function insertRelease(db: DatabaseSync, release: NewRelease): void {
  db.prepare(
    "INSERT INTO self_releases (id, started_at, head, tickets, anchor, closable, untrusted, shipped_commits, reverted, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing')",
  ).run(
    release.id,
    release.startedAt,
    release.head,
    JSON.stringify(release.tickets),
    release.anchor,
    JSON.stringify(release.closable),
    JSON.stringify(release.untrusted),
    JSON.stringify(release.commits ?? []),
    release.reverted === undefined ? null : JSON.stringify(release.reverted),
  );
}

export function countCloseAttempt(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE self_releases SET close_attempts = close_attempts + 1 WHERE id = ?').run(id);
}

export function countRecordAttempt(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE self_releases SET record_attempts = record_attempts + 1 WHERE id = ?').run(id);
}

export function finalReleaseOf(db: DatabaseSync, head: string): string | undefined {
  const raw = db.prepare("SELECT reason FROM self_releases WHERE (head = ? OR candidate_of = ? OR joined_head = ?) AND state IN ('failed', 'succeeded') LIMIT 1").get(head, head, head);
  return raw === undefined ? undefined : String(raw['reason'] ?? '');
}

export function recordFinal(db: DatabaseSync, release: NewRelease, reason: string): void {
  insertRelease(db, release);
  endRelease(db, release.id, { state: 'failed', reason, at: release.startedAt });
}

export function setCredentialId(db: DatabaseSync, id: string, credentialId: string | null): void {
  db.prepare('UPDATE self_releases SET credential_id = ? WHERE id = ?').run(credentialId, id);
}

export function unrevokedCredentials(db: DatabaseSync, endedAfterIso: string): Array<{ id: string; credentialId: string }> {
  return db.prepare("SELECT id, credential_id FROM self_releases WHERE credential_id IS NOT NULL AND state NOT IN ('preparing', 'submitted') AND ended_at > ?")
    .all(endedAfterIso)
    .map((raw) => ({ id: String(raw['id']), credentialId: String(raw['credential_id']) }));
}

export function markSubmitted(db: DatabaseSync, id: string, selfDeployId: string, notes?: ReleaseNotes, reviewedFiles?: readonly string[], review?: ReleaseReview): void {
  db.prepare("UPDATE self_releases SET state = 'submitted', self_deploy_id = ?, notes = ?, reviewed_files = ?, review = ? WHERE id = ?").run(
    selfDeployId,
    notes === undefined ? null : JSON.stringify(notes),
    reviewedFiles === undefined ? null : JSON.stringify(reviewedFiles),
    review === undefined ? null : JSON.stringify(review),
    id,
  );
}

export function endRelease(
  db: DatabaseSync,
  id: string,
  end: {
    state: EndedReleaseState;
    reason: string;
    at: string;
    retryAfter?: string;
    countsTowardCap?: boolean;
    inFlightHold?: boolean;
  },
): void {
  db.prepare('UPDATE self_releases SET state = ?, reason = ?, ended_at = ?, retry_after = ?, counts_toward_cap = ?, in_flight_hold = ? WHERE id = ?').run(
    end.state,
    end.reason,
    end.at,
    end.retryAfter ?? null,
    end.countsTowardCap === true ? 1 : 0,
    end.inFlightHold === true ? 1 : 0,
    id,
  );
}

export function deferredTriesOf(db: DatabaseSync, mainHead: string): number {
  const raw = db.prepare("SELECT COUNT(*) AS n FROM self_releases WHERE COALESCE(candidate_of, head) = ? AND state = 'deferred' AND counts_toward_cap = 1").get(mainHead);
  return Number(raw?.['n'] ?? 0);
}

export function putOffSince(db: DatabaseSync): string | undefined {
  const ended = db.prepare("SELECT started_at, state FROM self_releases WHERE state NOT IN ('preparing', 'submitted') ORDER BY started_at DESC, rowid DESC").all();
  const settled = ended.findIndex((raw) => raw['state'] !== 'deferred');
  const putOff = settled === -1 ? ended : ended.slice(0, settled);
  const [newest] = putOff;
  if (newest === undefined) return undefined;
  const shipped = db.prepare("SELECT 1 FROM self_deploy_outcomes WHERE state = 'succeeded' AND created_at > ? LIMIT 1").get(String(newest['started_at']));
  return shipped === undefined ? optionalText(putOff.at(-1)?.['started_at']) : undefined;
}

export function retryAfter(db: DatabaseSync, nowIso: string): string | undefined {
  const raw = db.prepare('SELECT MAX(retry_after) AS until FROM self_releases WHERE retry_after IS NOT NULL AND in_flight_hold = 0').get();
  const until = optionalText(raw?.['until']);
  return until !== undefined && until > nowIso ? until : undefined;
}

export function waitsOnInFlight(db: DatabaseSync, head: string, nowIso: string): boolean {
  return db.prepare('SELECT 1 FROM self_releases WHERE in_flight_hold = 1 AND retry_after > ? AND (head = ? OR candidate_of = ?) LIMIT 1').get(nowIso, head, head) !== undefined;
}

export interface StoredFinding {
  severity: string;
  ticket?: string;
  text: string;
}

function findingsOf(raw: unknown): StoredFinding[] {
  if (typeof raw !== 'string' || raw === '') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const { severity, ticket, text } = item as Record<string, unknown>;
    if (typeof severity !== 'string' || typeof text !== 'string') return [];
    return [typeof ticket === 'string' ? { severity, ticket, text } : { severity, text }];
  });
}

export function recordFindings(db: DatabaseSync, id: string, findings: readonly StoredFinding[]): void {
  db.prepare('UPDATE self_releases SET findings = ? WHERE id = ?').run(JSON.stringify(findings), id);
}

export interface RefusedRelease {
  head: string;
  endedAt: string;
  tickets: string[];
  findings: StoredFinding[];
}

export function refusedReleases(db: DatabaseSync, sinceIso: string, exceptId = ''): RefusedRelease[] {
  const rows = db.prepare("SELECT head, ended_at, tickets, findings FROM self_releases WHERE findings IS NOT NULL AND ended_at >= ? AND id != ? ORDER BY ended_at DESC").all(sinceIso, exceptId);
  return rows.map((raw) => ({ head: String(raw['head']), endedAt: String(raw['ended_at']), tickets: idList(raw['tickets']), findings: findingsOf(raw['findings']) }));
}

export interface CandidateRecord {
  branch: string;
  picked: string[];
}

export function recordCandidate(db: DatabaseSync, id: string, candidate: CandidateRecord & { of: string }): void {
  db.prepare('UPDATE self_releases SET candidate_branch = ?, candidate_picked = ?, candidate_of = ? WHERE id = ?').run(candidate.branch, JSON.stringify(candidate.picked), candidate.of, id);
}

export function liveCandidateOf(db: DatabaseSync, head: string): (CandidateRecord & { of: string | undefined }) | undefined {
  const raw = db.prepare("SELECT candidate_branch, candidate_picked, candidate_of FROM self_releases WHERE head = ? AND state = 'succeeded' AND candidate_branch IS NOT NULL ORDER BY started_at DESC LIMIT 1").get(head);
  if (raw === undefined) return undefined;
  return { branch: String(raw['candidate_branch']), picked: idList(raw['candidate_picked']), of: optionalText(raw['candidate_of']) };
}

export function recordJoinedHead(db: DatabaseSync, candidate: string, joined: string): void {
  db.prepare('UPDATE self_releases SET joined_head = ? WHERE head = ? AND candidate_branch IS NOT NULL').run(joined, candidate);
}

export function candidateById(db: DatabaseSync, id: string): { branch: string; of: string | undefined } | undefined {
  const raw = db.prepare('SELECT candidate_branch, candidate_of FROM self_releases WHERE id = ? AND candidate_branch IS NOT NULL').get(id);
  return raw === undefined ? undefined : { branch: String(raw['candidate_branch']), of: optionalText(raw['candidate_of']) };
}

export function lastShippedCandidateOf(db: DatabaseSync): string | undefined {
  const raw = db.prepare("SELECT candidate_of FROM self_releases WHERE state = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1").get();
  return raw === undefined ? undefined : optionalText(raw['candidate_of']);
}

export function endedFor(db: DatabaseSync, head: string, reason: string): boolean {
  return db.prepare('SELECT 1 FROM self_releases WHERE head = ? AND reason LIKE ? LIMIT 1').get(head, `%${reason}%`) !== undefined;
}

export function recordHeld(db: DatabaseSync, id: string, held: readonly string[], blamed: readonly string[]): void {
  db.prepare('UPDATE self_releases SET held_tickets = ?, held_blamed = ? WHERE id = ?').run(JSON.stringify(held), JSON.stringify(blamed), id);
}

export function blamedFor(db: DatabaseSync, head: string, exceptId: string): string[] {
  const raw = db.prepare('SELECT held_tickets, held_blamed FROM self_releases WHERE head = ? AND id != ? AND held_tickets IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(head, exceptId);
  if (raw === undefined) return [];
  return raw['held_blamed'] === null ? idList(raw['held_tickets']) : idList(raw['held_blamed']);
}

export function newestRefusedId(db: DatabaseSync): string | undefined {
  const raw = db.prepare('SELECT id, state FROM self_releases ORDER BY started_at DESC, rowid DESC LIMIT 1').get();
  return raw?.['state'] === 'failed' || raw?.['state'] === 'abandoned' ? String(raw['id']) : undefined;
}

export function releasedCommits(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT head, shipped_commits FROM self_releases WHERE state = 'succeeded'").all();
  return new Set(rows.flatMap((raw) => [String(raw['head']), ...idList(raw['shipped_commits'] ?? '[]')]));
}

export function succeededReleasesFrom(db: DatabaseSync, id: string): ReleaseRow[] {
  const releases = db.prepare("SELECT * FROM self_releases WHERE state = 'succeeded' ORDER BY started_at, rowid").all().map(rowOf);
  const first = releases.findIndex((release) => release.id === id);
  return first < 0 ? [] : releases.slice(first);
}

export function latestLiveRelease(db: DatabaseSync): ReleaseRow | undefined {
  const raw = db.prepare("SELECT * FROM self_releases WHERE state = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1").get();
  return raw === undefined ? undefined : rowOf(raw);
}

export function isShipped(db: DatabaseSync, ticket: string, commit: string): boolean {
  const rows = db.prepare("SELECT * FROM self_releases WHERE state = 'succeeded'").all().map(rowOf);
  return rows.some((release) => release.tickets.includes(ticket)) && rows.some((release) => release.head === commit || release.commits.includes(commit));
}

export interface ReleaseOutcome {
  state: ReleaseRow['state'];
  reason: string | undefined;
  findings: StoredFinding[];
}

function outcomeOf(raw: Record<string, unknown>): ReleaseOutcome {
  return { state: String(raw['state']) as ReleaseRow['state'], reason: optionalText(raw['reason']), findings: findingsOf(raw['findings']) };
}

export function latestReleaseOfHead(db: DatabaseSync, head: string): ReleaseOutcome | undefined {
  const raw = db.prepare('SELECT state, reason, findings FROM self_releases WHERE head = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(head);
  return raw === undefined ? undefined : outcomeOf(raw);
}

export function latestReleaseSince(db: DatabaseSync, sinceIso: string): ReleaseOutcome | undefined {
  const raw = db.prepare('SELECT state, reason, findings, candidate_of FROM self_releases WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(sinceIso);
  if (raw === undefined) return undefined;
  const triedFor = raw['state'] === 'abandoned' ? optionalText(raw['candidate_of']) : undefined;
  const refusedMain = triedFor !== undefined
    ? db.prepare("SELECT state, reason, findings FROM self_releases WHERE head = ? AND state = 'failed' AND started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(triedFor, sinceIso)
    : undefined;
  return outcomeOf(refusedMain ?? raw);
}
