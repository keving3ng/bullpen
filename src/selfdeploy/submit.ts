import { createKegRequester, KegError } from '../clients/keg.js';
import type { ReleaseNotes } from './plain-notes.js';
import type { KegReview } from './reviewer.js';
import { isRecord } from '../errors.js';

/** Bullpen's own Keg service: the only service with a self-deploy endpoint. */
export const SELF_DEPLOY_SERVICE = 'bullpen';
/** Keg's terminal success state for a self-deploy. */
export const SUCCEEDED_STATE = 'succeeded';

const SELF_DEPLOYS_PATH = `/api/services/${SELF_DEPLOY_SERVICE}/self-deploys`;
const RELEASES_PATH = `/api/services/${SELF_DEPLOY_SERVICE}/releases`;
/** A full lowercase git commit SHA, as Keg requires and reports it. */
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
/** Keg's self_deploy_id. */
export const SELF_DEPLOY_ID_PATTERN = /^[0-9a-f]{32}$/;
/** Enough history to find the newest succeeded self-deploy behind a few failed or rejected ones. */
const RECENT_LIMIT = 20;
const STATUS_BAD_RESPONSE = 502;
/** The list endpoint answers `{"items": [...]}`, newest first. */
const LIST_KEY = 'items';

export interface KegConnection {
  kegUrl: string;
  agent: string;
  /** The run's minted Keg credential: sent only as the bearer, never logged or returned. */
  token: string;
}

export interface SelfDeploySubmission {
  commitSha: string;
  workbenchTaskId: string;
  /** BULLPEN-163: the release job's attempt id, so a retry after a Keg failure is a new request, not a replay. */
  attempt?: string;
  title: string;
  review: KegReview;
  /** BULLPEN-208: the release's plain notes, sent as `changes` and `why_together` (INFRA-93; a Keg without them ignores them). */
  notes?: ReleaseNotes;
}

export interface SelfDeployAccepted {
  self_deploy_id: string;
  state: string;
}

export interface SelfDeploySummary {
  state: string;
  commitSha: string;
}

type JsonRecord = Record<string, unknown>;

/** The idempotency key Keg dedupes on: one submit per ticket and commit (and release-job attempt, when given). */
export function selfDeployIdempotencyKey(ticket: string, commitSha: string, attempt?: string): string {
  return attempt === undefined ? `${ticket}-${commitSha}` : `${ticket}-${commitSha}-${attempt}`;
}

/**
 * The request body: the contract's fields (keg-self-deploy-contract.md §3), plus BULLPEN-208's plain notes when the
 * release job wrote them: `changes` (one plain sentence per ticket) and `why_together` (only with more than one).
 * Keg ignores fields it does not know (SELF-DEPLOY.md `validated_request`), so an older Keg still takes the request.
 */
export function selfDeployBody(submission: SelfDeploySubmission): JsonRecord {
  const { notes } = submission;
  const plain = notes === undefined ? {} : { changes: notes.changes, ...(notes.together === undefined ? {} : { why_together: notes.together }) };
  return {
    ...plain,
    commit_sha: submission.commitSha,
    workbench_task_id: submission.workbenchTaskId,
    idempotency_key: selfDeployIdempotencyKey(submission.workbenchTaskId, submission.commitSha, submission.attempt),
    title: submission.title,
    reviewer_verdict: submission.review.reviewer_verdict,
    reviewer_summary: submission.review.reviewer_summary,
  };
}

function parseAccepted(payload: unknown): SelfDeployAccepted {
  if (!isRecord(payload)) throw new KegError('keg returned a non-object self-deploy', STATUS_BAD_RESPONSE);
  const { self_deploy_id: id, state } = payload;
  if (typeof id !== 'string' || !SELF_DEPLOY_ID_PATTERN.test(id) || typeof state !== 'string' || state === '') {
    throw new KegError('keg returned a malformed self-deploy', STATUS_BAD_RESPONSE);
  }
  return { self_deploy_id: id, state };
}

/**
 * Asks Keg to deploy `commitSha` (already on main). Resolves to Keg's 202 body; a refusal rejects
 * with a KegError whose `code` is Keg's verbatim (`self_deploy_frozen`, `self_deploy_in_flight`, ...).
 */
export async function submitSelfDeploy(connection: KegConnection, submission: SelfDeploySubmission, fetchFn: typeof fetch): Promise<SelfDeployAccepted> {
  if (!COMMIT_SHA_PATTERN.test(submission.commitSha)) throw new Error('commit_sha must be 40 lowercase hex characters');
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  const payload = await send({ method: 'POST', path: SELF_DEPLOYS_PATH, token: connection.token, body: selfDeployBody(submission) });
  return parseAccepted(payload);
}

function listEntries(payload: unknown): unknown[] {
  if (!isRecord(payload)) throw new KegError('keg returned a non-object self-deploy list', STATUS_BAD_RESPONSE);
  const items = payload[LIST_KEY];
  if (!Array.isArray(items)) throw new KegError('keg self-deploy list has no items', STATUS_BAD_RESPONSE);
  return items;
}

function summaryOf(entry: unknown): SelfDeploySummary | undefined {
  if (!isRecord(entry)) return undefined;
  const { state, commit_sha: commitSha } = entry;
  if (typeof state !== 'string' || typeof commitSha !== 'string' || !COMMIT_SHA_PATTERN.test(commitSha)) return undefined;
  return { state, commitSha };
}

/** Keg's recent self-deploys, newest first; entries without a state and a 40-hex commit are dropped. */
export async function listRecentSelfDeploys(connection: KegConnection, fetchFn: typeof fetch): Promise<SelfDeploySummary[]> {
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  const payload = await send({ method: 'GET', path: `${SELF_DEPLOYS_PATH}?limit=${RECENT_LIMIT}`, token: connection.token });
  const summaries: SelfDeploySummary[] = [];
  for (const entry of listEntries(payload)) {
    const summary = summaryOf(entry);
    if (summary !== undefined) summaries.push(summary);
  }
  return summaries;
}

/**
 * The commit on Keg's newest bullpen release: the base Keg diffs a self-deploy against. Undefined when the
 * newest release records none (admin deploys write null; Keg then classifies the request protected).
 * Throws when the releases list cannot be read (the minted credential may not be allowed to).
 */
export async function liveReleaseCommit(connection: KegConnection, fetchFn: typeof fetch): Promise<string | undefined> {
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  const [newest] = listEntries(await send({ method: 'GET', path: RELEASES_PATH, token: connection.token }));
  if (!isRecord(newest)) return undefined;
  const commit = newest['commit'];
  return typeof commit === 'string' && COMMIT_SHA_PATTERN.test(commit) ? commit : undefined;
}

/** The commit of the newest succeeded self-deploy, if any: the best local guess at the live commit. */
export function lastSucceededCommit(recent: SelfDeploySummary[]): string | undefined {
  return recent.find((summary) => summary.state === SUCCEEDED_STATE)?.commitSha;
}

/** Why Keg refused, for the blocker reason: Keg's code verbatim when it sent one, else its message. */
export function refusalReason(error: unknown): string {
  if (error instanceof KegError) return error.code ?? `HTTP ${error.status}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** One self-deploy as `GET .../self-deploys/<id>` reports it (contract §3); only the fields Bullpen reads. */
export interface SelfDeployStatus {
  id: string;
  state: string;
  workbench_task_id: string | null;
  commit_sha: string | null;
  /** Epoch ms when Keg accepted it; null when Keg did not say. */
  created_at: number | null;
  release_id: string | null;
  watch_result: string | null;
  watch_reason: string | null;
  error: string | null;
  code: string | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseStatus(payload: unknown): SelfDeployStatus {
  if (!isRecord(payload)) throw new KegError('keg returned a non-object self-deploy status', STATUS_BAD_RESPONSE);
  const { id, state, workbench_task_id: taskId, commit_sha: commitSha, created_at: createdAt, release_id: releaseId, watch, error, code } = payload;
  if (typeof id !== 'string' || typeof state !== 'string' || state === '') {
    throw new KegError('keg returned a malformed self-deploy status', STATUS_BAD_RESPONSE);
  }
  const watchRecord = isRecord(watch) ? watch : {};
  return {
    id,
    state,
    workbench_task_id: stringOrNull(taskId),
    commit_sha: stringOrNull(commitSha),
    created_at: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null,
    release_id: stringOrNull(releaseId),
    watch_result: stringOrNull(watchRecord['result']),
    watch_reason: stringOrNull(watchRecord['reason']),
    error: stringOrNull(error),
    code: stringOrNull(code),
  };
}

/** The current state of one self-deploy. The id becomes a path segment, so only Keg's id shape is sent. */
export async function getSelfDeploy(connection: KegConnection, id: string, fetchFn: typeof fetch): Promise<SelfDeployStatus> {
  if (!SELF_DEPLOY_ID_PATTERN.test(id)) throw new Error('invalid self_deploy_id');
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  return parseStatus(await send({ method: 'GET', path: `${SELF_DEPLOYS_PATH}/${id}`, token: connection.token }));
}
