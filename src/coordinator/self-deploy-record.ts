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

const IN_PROGRESS_STATES: readonly string[] = ['queued', 'fetching', 'building', 'classified', 'approved', 'deploying', 'watching'];
const WATCH_PASSED = 'passed';
export const SELF_DEPLOY_OVERALL_LIMIT_MS = 2 * 60 * 60 * 1000;
export const SELF_DEPLOY_APPROVAL_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

export const APPROVAL_WAIT_MARKER = "waiting for Kevin's approval (keg-stamper)";

export function approvalWaitReason(selfDeployId: string): string {
  return `self-deploy ${APPROVAL_WAIT_MARKER}: ${selfDeployId}`;
}

export interface SelfDeployRecord {
  selfDeployId: string;
  commitSha: string;
  diff?: SelfDeployDiffStat;
  notes?: ReleaseNotes;
  reviewedFiles?: string[];
  review?: ReleaseReview;
}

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

const NotesSchema = z.object({ changes: z.array(z.string().max(400)).min(1).max(60), together: z.string().max(400).optional(), looserRule: z.string().max(400).optional() });

export function parseDiffStat(raw: unknown): SelfDeployDiffStat | undefined {
  const parsed = DiffStatSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function readSelfDeployRecord(path: string, ticket: string): SelfDeployRecord | undefined {
  const parsed = RecordFile.safeParse(readCoordinatorJson(path));
  if (!parsed.success || parsed.data.ticket !== ticket) return undefined;
  const record: SelfDeployRecord = { selfDeployId: parsed.data.self_deploy_id, commitSha: parsed.data.commit_sha };
  const diff = parseDiffStat(parsed.data.diff);
  if (diff !== undefined) record.diff = diff;
  const notes = NotesSchema.safeParse(parsed.data.notes);
  const reviewedFiles = ReviewedFilesSchema.safeParse(parsed.data.reviewed_files);
  if (reviewedFiles.success) record.reviewedFiles = reviewedFiles.data;
  if (notes.success) {
    const { changes, together, looserRule } = notes.data;
    record.notes = { changes, ...(together === undefined ? {} : { together }), ...(looserRule === undefined ? {} : { looserRule }) };
  }
  const review = ReleaseReviewSchema.safeParse(parsed.data.review);
  if (review.success) record.review = review.data.reason === undefined ? { clean: review.data.clean } : { clean: review.data.clean, reason: review.data.reason };
  return record;
}

export interface SelfDeployFacts {
  ticket: string;
  startedAtMs: number;
  commitSha: string;
  sinceMs: number | undefined;
  parkedAtMs: number | undefined;
}

export type FinishDecision = Extract<Decision, { kind: 'done' | 'blocked' }>;
type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

export type SelfDeployStep =
  | { kind: 'finish'; decision: FinishDecision }
  | { kind: 'park'; decision: BlockedDecision }
  | { kind: 'wait'; restartClock: boolean };

function blocked(reason: string): FinishDecision {
  return { kind: 'blocked', reason };
}

function mismatch(view: SelfDeployStatus, facts: SelfDeployFacts): string | undefined {
  if (view.workbench_task_id !== facts.ticket) return `self-deploy ${view.id} belongs to ticket ${String(view.workbench_task_id)}, not ${facts.ticket}`;
  if (view.commit_sha !== facts.commitSha) return `self-deploy ${view.id} is for commit ${String(view.commit_sha)}, not the recorded ${facts.commitSha}`;
  if (view.created_at === null || view.created_at < facts.startedAtMs) return `self-deploy ${view.id} was created before this run started`;
  return undefined;
}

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

function pendingApprovalStep(view: SelfDeployStatus, facts: SelfDeployFacts, nowMs: number): SelfDeployStep {
  if (facts.parkedAtMs === undefined) return { kind: 'park', decision: { kind: 'blocked', reason: approvalWaitReason(view.id), cause: 'user_input' } };
  if (nowMs - facts.parkedAtMs < SELF_DEPLOY_APPROVAL_LIMIT_MS) return { kind: 'wait', restartClock: false };
  return { kind: 'finish', decision: blocked('self-deploy approval not given in 7 days') };
}

export function evaluateSelfDeploy(view: SelfDeployStatus, facts: SelfDeployFacts, nowMs: number): SelfDeployStep {
  const wrong = mismatch(view, facts);
  if (wrong !== undefined) return { kind: 'finish', decision: blocked(wrong) };
  if (view.state === SUCCEEDED) return { kind: 'finish', decision: succeededDecision(view) };
  if (FAILED_STATES.includes(view.state)) return { kind: 'finish', decision: blocked(`self-deploy ${view.state}: ${failureReason(view)} (${view.id})`) };
  if (view.state === PENDING_APPROVAL) return pendingApprovalStep(view, facts, nowMs);
  if (IN_PROGRESS_STATES.includes(view.state)) return inProgressStep(view, facts, nowMs);
  return { kind: 'finish', decision: blocked(`self-deploy ${view.id} is in a state Bullpen does not know: ${view.state}`) };
}
