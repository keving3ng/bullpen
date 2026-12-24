import { z } from 'zod';
import { FAILED_STATES, failureReason, PENDING_APPROVAL, SUCCEEDED } from '../selfdeploy/await-outcome.js';
import type { ReleaseNotes } from '../selfdeploy/plain-notes.js';
import { COMMIT_SHA_PATTERN, SELF_DEPLOY_ID_PATTERN } from '../selfdeploy/submit.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import type { Decision } from './finalize.js';
import type { CoordinatorResult } from './result.js';
import { readCoordinatorJson } from './result.js';
import { ReleaseReviewSchema } from '../selfdeploy/review-record.js';
import type { ReleaseReview } from '../selfdeploy/review-record.js';

/** Keg still working on these (contract §3): wait for them, up to SELF_DEPLOY_OVERALL_LIMIT_MS. */
const IN_PROGRESS_STATES: readonly string[] = ['queued', 'fetching', 'building', 'classified', 'approved', 'deploying', 'watching'];
/** Keg's health watch result for a release that stayed healthy. */
const WATCH_PASSED = 'passed';
/** A self-deploy still in progress this long after Bullpen started waiting is blocked (verification). */
export const SELF_DEPLOY_OVERALL_LIMIT_MS = 2 * 60 * 60 * 1000;
/** A self-deploy waiting this long for Kevin's tap after the ticket was blocked for it is given up (verification). */
export const SELF_DEPLOY_APPROVAL_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

/** In every blocker reason that waits on Kevin's keg-stamper tap (also read by the history feed, BULLPEN-96). */
export const APPROVAL_WAIT_MARKER = "waiting for Kevin's approval (keg-stamper)";

/** The blocker reason of a ticket parked on Kevin's approval; also how Bullpen recognises its own park later. */
export function approvalWaitReason(selfDeployId: string): string {
  return `self-deploy ${APPROVAL_WAIT_MARKER}: ${selfDeployId}`;
}

/** What `npm run self-deploy` recorded in the run dir. Coordinator-written: checked against Keg's own view. */
export interface SelfDeployRecord {
  selfDeployId: string;
  commitSha: string;
  /** BULLPEN-56: the size of the diff the reviewer saw, for Kevin's approval notice; absent when unknown. */
  diff?: SelfDeployDiffStat;
  /** BULLPEN-208: the release's plain notes as sent to Keg (release job only); each sentence is checked again before use. */
  notes?: ReleaseNotes;
  /** BULLPEN-209: every file the reviewer read the whole diff of; absent in a record from before it was kept. */
  reviewedFiles?: string[];
  /** The reviewer's verdict on exactly this release; absent in a record from before it was kept. */
  review?: ReleaseReview;
}

/** `git diff --shortstat` counts. Only numbers: the notice text never carries coordinator-written strings from here. */
export interface SelfDeployDiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const DiffStatSchema = z.object({ files: Count, insertions: Count, deletions: Count });

const RecordFile = z.object({
  self_deploy_id: z.string().regex(SELF_DEPLOY_ID_PATTERN),
  ticket: z.string().min(1),
  commit_sha: z.string().regex(COMMIT_SHA_PATTERN),
  diff: z.unknown().optional(),
  notes: z.unknown().optional(),
  reviewed_files: z.unknown().optional(),
  review: z.unknown().optional(),
});
const ReviewedFilesSchema = z.array(z.string().max(4096)).max(100_000);

const NotesSchema = z.object({ changes: z.array(z.string().max(400)).min(1).max(60), together: z.string().max(400).optional() });

/** A diff stat when `raw` is a valid one; undefined otherwise (a bad stat never invalidates the record). */
export function parseDiffStat(raw: unknown): SelfDeployDiffStat | undefined {
  const parsed = DiffStatSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** The record in `path` when it is valid and names this ticket; undefined otherwise. */
export function readSelfDeployRecord(path: string, ticket: string): SelfDeployRecord | undefined {
  const parsed = RecordFile.safeParse(readCoordinatorJson(path));
  if (!parsed.success || parsed.data.ticket !== ticket) return undefined;
  const record: SelfDeployRecord = { selfDeployId: parsed.data.self_deploy_id, commitSha: parsed.data.commit_sha };
  const diff = parseDiffStat(parsed.data.diff);
  if (diff !== undefined) record.diff = diff;
  const notes = NotesSchema.safeParse(parsed.data.notes);
  const reviewedFiles = ReviewedFilesSchema.safeParse(parsed.data.reviewed_files);
  if (reviewedFiles.success) record.reviewedFiles = reviewedFiles.data;
  if (notes.success) record.notes = notes.data.together === undefined ? { changes: notes.data.changes } : { changes: notes.data.changes, together: notes.data.together };
  const review = ReleaseReviewSchema.safeParse(parsed.data.review);
  if (review.success) record.review = review.data.reason === undefined ? { clean: review.data.clean } : { clean: review.data.clean, reason: review.data.reason };
  return record;
}

/** What Bullpen knows about the run a self-deploy must belong to. */
export interface SelfDeployFacts {
  ticket: string;
  /** The run's start (epoch ms): Keg's self-deploy must have been created after it. */
  startedAtMs: number;
  commitSha: string;
  /** When the in-progress clock started (epoch ms); undefined after a park: the next in-progress view restarts it. */
  sinceMs: number | undefined;
  /** When the ticket was blocked for Kevin's approval (epoch ms); undefined if it never was. */
  parkedAtMs: number | undefined;
}

export type FinishDecision = Extract<Decision, { kind: 'done' | 'blocked' }>;
type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

/**
 * - `finish`: Keg decided (or the record is not this run's): finish the ticket.
 * - `park`: Keg waits for Kevin's tap: block the ticket (user_input) now and keep waiting.
 * - `wait`: check again next interval; `restartClock` when the in-progress clock must start now (after a park).
 */
export type SelfDeployStep =
  | { kind: 'finish'; decision: FinishDecision }
  | { kind: 'park'; decision: BlockedDecision }
  | { kind: 'wait'; restartClock: boolean };

function blocked(reason: string): FinishDecision {
  return { kind: 'blocked', reason };
}

/** Why Keg's view is not this run's self-deploy, or undefined when it is. */
function mismatch(view: SelfDeployStatus, facts: SelfDeployFacts): string | undefined {
  if (view.workbench_task_id !== facts.ticket) return `self-deploy ${view.id} belongs to ticket ${String(view.workbench_task_id)}, not ${facts.ticket}`;
  if (view.commit_sha !== facts.commitSha) return `self-deploy ${view.id} is for commit ${String(view.commit_sha)}, not the recorded ${facts.commitSha}`;
  if (view.created_at === null || view.created_at < facts.startedAtMs) return `self-deploy ${view.id} was created before this run started`;
  return undefined;
}

/** Done means live and healthy: a release and a passed health watch. */
function succeededDecision(view: SelfDeployStatus): FinishDecision {
  if (view.release_id === null) return blocked(`self-deploy ${view.id} succeeded but Keg reported no release_id`);
  if (view.watch_result !== WATCH_PASSED) return blocked(`self-deploy ${view.id} succeeded but its health watch is ${String(view.watch_result)}`);
  const evidence: CoordinatorResult['evidence'] = { release_id: view.release_id, health: `watch ${view.watch_result}` };
  if (view.commit_sha !== null) evidence.commit = view.commit_sha;
  const result: CoordinatorResult = { status: 'done', summary: `Self-deploy ${view.id} succeeded (Bullpen read the outcome from Keg).`, evidence };
  return { kind: 'done', result };
}

function inProgressStep(view: SelfDeployStatus, facts: SelfDeployFacts, nowMs: number): SelfDeployStep {
  if (facts.sinceMs === undefined) return { kind: 'wait', restartClock: true };
  if (nowMs - facts.sinceMs < SELF_DEPLOY_OVERALL_LIMIT_MS) return { kind: 'wait', restartClock: false };
  return { kind: 'finish', decision: blocked(`self-deploy still ${view.state} after 2 h: ${view.id}`) };
}

/** Parks the ticket once; then waits for Kevin's tap, up to SELF_DEPLOY_APPROVAL_LIMIT_MS. */
function pendingApprovalStep(view: SelfDeployStatus, facts: SelfDeployFacts, nowMs: number): SelfDeployStep {
  if (facts.parkedAtMs === undefined) return { kind: 'park', decision: { kind: 'blocked', reason: approvalWaitReason(view.id), cause: 'user_input' } };
  if (nowMs - facts.parkedAtMs < SELF_DEPLOY_APPROVAL_LIMIT_MS) return { kind: 'wait', restartClock: false };
  return { kind: 'finish', decision: blocked('self-deploy approval not given in 7 days') };
}

/** The next step for a run awaiting Keg, from Keg's view of its self-deploy. */
export function evaluateSelfDeploy(view: SelfDeployStatus, facts: SelfDeployFacts, nowMs: number): SelfDeployStep {
  const wrong = mismatch(view, facts);
  if (wrong !== undefined) return { kind: 'finish', decision: blocked(wrong) };
  if (view.state === SUCCEEDED) return { kind: 'finish', decision: succeededDecision(view) };
  if (FAILED_STATES.includes(view.state)) return { kind: 'finish', decision: blocked(`self-deploy ${view.state}: ${failureReason(view)} (${view.id})`) };
  if (view.state === PENDING_APPROVAL) return pendingApprovalStep(view, facts, nowMs);
  if (IN_PROGRESS_STATES.includes(view.state)) return inProgressStep(view, facts, nowMs);
  return { kind: 'finish', decision: blocked(`self-deploy ${view.id} is in a state Bullpen does not know: ${view.state}`) };
}
