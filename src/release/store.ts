/**
 * BULLPEN-163: the release job's rows (table `self_releases`). At most one row is open (`preparing` or `submitted`) at a
 * time; the job opens one only when none is. A row survives a restart: Keg's deploy replaces the container that
 * submitted it, and the next beat finishes it from Keg's record. The table is created in src/store/db.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ReleaseNotes } from '../selfdeploy/plain-notes.js';
import { ReleaseReviewSchema } from '../selfdeploy/review-record.js';
import type { ReleaseReview } from '../selfdeploy/review-record.js';

/** `preparing`: workspace, tests and reviewer, before Keg answered. `submitted`: Keg accepted it (self_deploy_id set). */
export type OpenReleaseState = 'preparing' | 'submitted';
/** How a release ended. `deferred`: Keg was frozen or rate limited; the job tries again after `retry_after`. */
export type EndedReleaseState = 'succeeded' | 'failed' | 'deferred' | 'abandoned';

export interface ReleaseRow {
  id: string;
  startedAt: string;
  head: string;
  /** Every ticket the release ships, oldest first; the anchor is one of them. */
  tickets: string[];
  /** The ticket Keg's credential and self-deploy name (provenance). */
  anchor: string;
  /** The tickets the job may close once live: trusted, and named by a commit that is not a revert. */
  closable: string[];
  /** Shipped tickets that fail the trust rule; with any, the anchor is one of them, so Keg asks Kevin's tap. */
  untrusted: string[];
  /** BULLPEN-201: the main commits this release ships; empty for a row that predates the column. */
  commits: string[];
  /** How many times closing the shipped tickets has been tried (a failed close is retried on later beats). */
  closeAttempts: number;
  state: OpenReleaseState | EndedReleaseState;
  selfDeployId: string | undefined;
  credentialId: string | undefined;
  /** BULLPEN-208: the plain notes Keg was sent, once it accepted the release; undefined before or when none were written. */
  notes: ReleaseNotes | undefined;
  /** BULLPEN-209: the files the reviewer read whole, once Keg accepted the release; undefined before or when not recorded. */
  reviewedFiles: string[] | undefined;
  /** BULLPEN-452: the reviewer's verdict on this release; undefined when none was recorded. */
  review: ReleaseReview | undefined;
}

export interface NewRelease {
  id: string;
  startedAt: string;
  head: string;
  tickets: readonly string[];
  anchor: string;
  closable: readonly string[];
  untrusted: readonly string[];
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
  const { changes, together } = parsed as Record<string, unknown>;
  if (!Array.isArray(changes)) return undefined;
  return { changes: changes.map(String), ...(typeof together === 'string' ? { together } : {}) };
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
    tickets: idList(raw['tickets']),
    anchor: String(raw['anchor']),
    closable: idList(raw['closable']),
    untrusted: idList(raw['untrusted']),
    commits: idList(raw['shipped_commits'] ?? '[]'),
    closeAttempts: Number(raw['close_attempts'] ?? 0),
    state: String(raw['state']) as ReleaseRow['state'],
    selfDeployId: optionalText(raw['self_deploy_id']),
    credentialId: optionalText(raw['credential_id']),
    notes: notesOf(raw['notes']),
    review: reviewOf(raw['review']),
    reviewedFiles: raw['reviewed_files'] === null || raw['reviewed_files'] === undefined ? undefined : idList(raw['reviewed_files']),
  };
}

/** The one open release, if any. */
export function openRelease(db: DatabaseSync): ReleaseRow | undefined {
  const raw = db.prepare("SELECT * FROM self_releases WHERE state IN ('preparing', 'submitted') ORDER BY started_at DESC LIMIT 1").get();
  return raw === undefined ? undefined : rowOf(raw);
}

export function insertRelease(db: DatabaseSync, release: NewRelease): void {
  db.prepare(
    "INSERT INTO self_releases (id, started_at, head, tickets, anchor, closable, untrusted, shipped_commits, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing')",
  ).run(
    release.id,
    release.startedAt,
    release.head,
    JSON.stringify(release.tickets),
    release.anchor,
    JSON.stringify(release.closable),
    JSON.stringify(release.untrusted),
    JSON.stringify(release.commits ?? []),
  );
}

/** Records one more try at closing the shipped tickets of a live release. */
export function countCloseAttempt(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE self_releases SET close_attempts = close_attempts + 1 WHERE id = ?').run(id);
}

/**
 * BULLPEN-163: the reason a release of `head` already ended for good (failed, rejected, or shipped), if one did. The job
 * never starts another release of that head: a failure waits for main to move, and Kevin's rejection is never re-asked.
 */
export function finalReleaseOf(db: DatabaseSync, head: string): string | undefined {
  // BULLPEN-201: a held-out candidate refused for good (its tests or reviewer, Kevin, Keg's rollback) ends its main head too.
  const raw = db.prepare("SELECT reason FROM self_releases WHERE (head = ? OR candidate_of = ?) AND state IN ('failed', 'succeeded') LIMIT 1").get(head, head);
  return raw === undefined ? undefined : String(raw['reason'] ?? '');
}

/** A release of `head` that ends before it starts: Keg already decided this commit for good (never resubmitted). */
export function recordFinal(db: DatabaseSync, release: NewRelease, reason: string): void {
  insertRelease(db, release);
  endRelease(db, release.id, { state: 'failed', reason, at: release.startedAt });
}

/** The minted Keg credential's id (never the token), so a restart can revoke it. Null once revoked. */
export function setCredentialId(db: DatabaseSync, id: string, credentialId: string | null): void {
  db.prepare('UPDATE self_releases SET credential_id = ? WHERE id = ?').run(credentialId, id);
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
    /** A deferred try that ran and failed for a reason other than Keg being busy (counted by deferredTriesOf). */
    countsTowardCap?: boolean;
  },
): void {
  db.prepare('UPDATE self_releases SET state = ?, reason = ?, ended_at = ?, retry_after = ?, counts_toward_cap = ? WHERE id = ?').run(
    end.state,
    end.reason,
    end.at,
    end.retryAfter ?? null,
    end.countsTowardCap === true ? 1 : 0,
    id,
  );
}

/** BULLPEN-163: deferred tries of `head` that count toward the retry cap (Keg-busy deferrals do not). */
export function deferredTriesOf(db: DatabaseSync, head: string): number {
  const raw = db.prepare("SELECT COUNT(*) AS n FROM self_releases WHERE head = ? AND state = 'deferred' AND counts_toward_cap = 1").get(head);
  return Number(raw?.['n'] ?? 0);
}

/** The latest retry time a deferred release set, if it is still in the future. */
export function retryAfter(db: DatabaseSync, nowIso: string): string | undefined {
  const raw = db.prepare('SELECT MAX(retry_after) AS until FROM self_releases WHERE retry_after IS NOT NULL').get();
  const until = optionalText(raw?.['until']);
  return until !== undefined && until > nowIso ? until : undefined;
}

/** BULLPEN-236: one blocking finding of a refused release, as Leon reads it and the failure notice names it. */
export interface StoredFinding {
  severity: string;
  /** The ticket whose change caused it, when the reviewer named one. */
  ticket?: string;
  /** One line, already redacted and bounded. */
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

/** BULLPEN-236: records what the reviewer found on a release it refused. */
export function recordFindings(db: DatabaseSync, id: string, findings: readonly StoredFinding[]): void {
  db.prepare('UPDATE self_releases SET findings = ? WHERE id = ?').run(JSON.stringify(findings), id);
}

/** BULLPEN-236: a refused release as Leon reads it. */
export interface RefusedRelease {
  head: string;
  endedAt: string;
  tickets: string[];
  findings: StoredFinding[];
}

/** BULLPEN-236: releases the reviewer refused that ended at or after `sinceIso`, newest first; `exceptId` left out. */
export function refusedReleases(db: DatabaseSync, sinceIso: string, exceptId = ''): RefusedRelease[] {
  const rows = db.prepare("SELECT head, ended_at, tickets, findings FROM self_releases WHERE findings IS NOT NULL AND ended_at >= ? AND id != ? ORDER BY ended_at DESC").all(sinceIso, exceptId);
  return rows.map((raw) => ({ head: String(raw['head']), endedAt: String(raw['ended_at']), tickets: idList(raw['tickets']), findings: findingsOf(raw['findings']) }));
}

/** BULLPEN-201 (decision 6): a release of a held-out candidate: its branch and the main commits it carries. */
export interface CandidateRecord {
  branch: string;
  picked: string[];
}

/** Records a candidate release: its branch, the main commits it carries, and the main head it was built from (`of`). */
export function recordCandidate(db: DatabaseSync, id: string, candidate: CandidateRecord & { of: string }): void {
  db.prepare('UPDATE self_releases SET candidate_branch = ?, candidate_picked = ?, candidate_of = ? WHERE id = ?').run(candidate.branch, JSON.stringify(candidate.picked), candidate.of, id);
}

/** The candidate a live release of `head` shipped, when `head` is a candidate (not a main commit). */
export function liveCandidateOf(db: DatabaseSync, head: string): (CandidateRecord & { of: string | undefined }) | undefined {
  const raw = db.prepare("SELECT candidate_branch, candidate_picked, candidate_of FROM self_releases WHERE head = ? AND state = 'succeeded' AND candidate_branch IS NOT NULL ORDER BY started_at DESC LIMIT 1").get(head);
  if (raw === undefined) return undefined;
  return { branch: String(raw['candidate_branch']), picked: idList(raw['candidate_picked']), of: optionalText(raw['candidate_of']) };
}

/** BULLPEN-201: the tickets a main head's release held out (its candidate was built without them). */
export function recordHeld(db: DatabaseSync, id: string, held: readonly string[], blamed: readonly string[]): void {
  db.prepare('UPDATE self_releases SET held_tickets = ?, held_blamed = ? WHERE id = ?').run(JSON.stringify(held), JSON.stringify(blamed), id);
}

/**
 * The tickets the reviewer blamed in an earlier release of main's `head` (newest hold), without the dependents held
 * with them: a candidate re-derives those from the blamed work. Every held ticket for a row that predates the split; none
 * when no release of it held any.
 */
export function blamedFor(db: DatabaseSync, head: string, exceptId: string): string[] {
  const raw = db.prepare('SELECT held_tickets, held_blamed FROM self_releases WHERE head = ? AND id != ? AND held_tickets IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(head, exceptId);
  if (raw === undefined) return [];
  return raw['held_blamed'] === null ? idList(raw['held_tickets']) : idList(raw['held_blamed']);
}

export function newestRefusedId(db: DatabaseSync): string | undefined {
  const raw = db.prepare('SELECT id, state FROM self_releases ORDER BY started_at DESC, rowid DESC LIMIT 1').get();
  return raw?.['state'] === 'failed' || raw?.['state'] === 'abandoned' ? String(raw['id']) : undefined;
}

/** The newest release that went live. */
export function latestLiveRelease(db: DatabaseSync): ReleaseRow | undefined {
  const raw = db.prepare("SELECT * FROM self_releases WHERE state = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1").get();
  return raw === undefined ? undefined : rowOf(raw);
}

/**
 * BULLPEN-427: the newest live release that names `ticket`, when it may close the ticket (trusted, and not reverted by
 * that release) and `commit` is live too. A release ends `succeeded` only after Keg's health watch passed.
 */
export function liveReleaseOf(db: DatabaseSync, ticket: string, commit: string): { release: ReleaseRow; releaseId: string } | undefined {
  const rows = db.prepare("SELECT * FROM self_releases WHERE state = 'succeeded' ORDER BY started_at DESC, rowid DESC").all();
  const live = rows.map((raw) => ({ release: rowOf(raw), releaseId: /^release (\S+)$/.exec(String(raw['reason'] ?? ''))?.[1] }));
  const named = live.find(({ release }) => release.tickets.includes(ticket));
  if (named?.releaseId === undefined || !named.release.closable.includes(ticket)) return undefined;
  if (!live.some(({ release }) => release.head === commit || release.commits.includes(commit))) return undefined;
  return { release: named.release, releaseId: named.releaseId };
}

export interface ReleaseOutcome {
  state: ReleaseRow['state'];
  reason: string | undefined;
}

export function latestReleaseSince(db: DatabaseSync, sinceIso: string): ReleaseOutcome | undefined {
  const raw = db.prepare('SELECT state, reason FROM self_releases WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(sinceIso);
  if (raw === undefined) return undefined;
  return { state: String(raw['state']) as ReleaseRow['state'], reason: optionalText(raw['reason']) };
}
