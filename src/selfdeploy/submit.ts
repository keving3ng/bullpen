import { createKegRequester, KegError } from '../clients/keg.js';
import type { ReleaseNotes } from './plain-notes.js';
import type { KegReview } from './reviewer.js';
import type { ReviewerAttestation } from './reviewer-attestation.js';
import { isRecord } from '../errors.js';

export const SELF_DEPLOY_SERVICE = 'bullpen';
export const SUCCEEDED_STATE = 'succeeded';

const SELF_DEPLOYS_PATH = `/api/services/${SELF_DEPLOY_SERVICE}/self-deploys`;
const RELEASES_PATH = `/api/services/${SELF_DEPLOY_SERVICE}/releases`;
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
export const SELF_DEPLOY_ID_PATTERN = /^[0-9a-f]{32}$/;
const RECENT_LIMIT = 20;
const STATUS_BAD_RESPONSE = 502;
const LIST_KEY = 'items';

export interface KegConnection {
  kegUrl: string;
  agent: string;
  token: string;
}

export interface SelfDeploySubmission {
  commitSha: string;
  workbenchTaskId: string;
  attempt?: string;
  title: string;
  review: KegReview;
  attestation?: ReviewerAttestation | undefined;
  notes?: ReleaseNotes;
  description?: string;
  looserRule?: string;
  ticketIds?: readonly string[];
  releaseBranch?: string | undefined;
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

export function selfDeployIdempotencyKey(ticket: string, commitSha: string, attempt?: string): string {
  return attempt === undefined ? `${ticket}-${commitSha}` : `${ticket}-${commitSha}-${attempt}`;
}

export function selfDeployBody(submission: SelfDeploySubmission): JsonRecord {
  const { notes, description, looserRule, ticketIds, releaseBranch, attestation } = submission;
  const told = {
    ...(description === undefined ? {} : { description }),
    ...(looserRule === undefined ? {} : { looser_rule: looserRule }),
    ...(ticketIds === undefined ? {} : { ticket_ids: ticketIds }),
    ...(releaseBranch === undefined ? {} : { release_branch: releaseBranch }),
    ...(attestation === undefined ? {} : { reviewer_attestation: attestation }),
  };
  const plain = notes === undefined ? {} : { changes: notes.changes, ...(notes.together === undefined ? {} : { why_together: notes.together }) };
  return {
    ...plain,
    ...told,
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

async function readList(connection: KegConnection, path: string, fetchFn: typeof fetch): Promise<unknown[]> {
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  return listEntries(await send({ method: 'GET', path, token: connection.token }));
}

const readRecentEntries = (connection: KegConnection, fetchFn: typeof fetch): Promise<unknown[]> => readList(connection, `${SELF_DEPLOYS_PATH}?limit=${RECENT_LIMIT}`, fetchFn);

function summariesOf(entries: readonly unknown[]): SelfDeploySummary[] {
  return entries.map(summaryOf).filter((summary) => summary !== undefined);
}

export async function listRecentSelfDeploys(connection: KegConnection, fetchFn: typeof fetch): Promise<SelfDeploySummary[]> {
  return summariesOf(await readRecentEntries(connection, fetchFn));
}

export async function liveReleaseCommit(connection: KegConnection, fetchFn: typeof fetch): Promise<string | undefined> {
  const [newest] = await readList(connection, RELEASES_PATH, fetchFn);
  if (!isRecord(newest)) return undefined;
  const commit = newest['commit'];
  return typeof commit === 'string' && COMMIT_SHA_PATTERN.test(commit) ? commit : undefined;
}

export async function recordedLiveCommit(connection: KegConnection, fetchFn: typeof fetch): Promise<string | null | undefined> {
  const [newest, ...older] = await readList(connection, RELEASES_PATH, fetchFn);
  if (newest === undefined) return undefined;
  const image = isRecord(newest) ? newest['image'] : undefined;
  const sameImage = typeof image === 'string' && image !== '' ? older.filter((release) => isRecord(release) && release['image'] === image) : [];
  return newestRecordedCommit([newest, ...sameImage]) ?? null;
}

export function lastSucceededCommit(recent: SelfDeploySummary[]): string | undefined {
  return recent.find((summary) => summary.state === SUCCEEDED_STATE)?.commitSha;
}

export type LiveBase = { kind: 'commit'; commit: string } | { kind: 'first_release' } | { kind: 'unreadable'; why: string };

function newestRecordedCommit(releases: readonly unknown[]): string | undefined {
  for (const release of releases) {
    if (!isRecord(release)) throw new KegError('keg returned a malformed release', STATUS_BAD_RESPONSE);
    const commit = release['commit'] ?? undefined;
    if (commit === undefined) continue;
    if (typeof commit !== 'string' || !COMMIT_SHA_PATTERN.test(commit)) throw new KegError('keg returned a release with a malformed commit', STATUS_BAD_RESPONSE);
    return commit;
  }
  return undefined;
}

export async function readLiveBase(connection: KegConnection, fetchFn: typeof fetch): Promise<LiveBase> {
  let releasesProblem: string | undefined;
  try {
    const commit = newestRecordedCommit(await readList(connection, RELEASES_PATH, fetchFn));
    if (commit !== undefined) return { kind: 'commit', commit };
  } catch (error) {
    releasesProblem = `releases: ${refusalReason(error)}`;
  }
  let entries: unknown[];
  try {
    entries = await readRecentEntries(connection, fetchFn);
  } catch (error) {
    return { kind: 'unreadable', why: [releasesProblem ?? 'releases: none records a commit', `self-deploys: ${refusalReason(error)}`].join('; ') };
  }
  const summaries = summariesOf(entries);
  const commit = lastSucceededCommit(summaries);
  if (commit !== undefined) return { kind: 'commit', commit };
  if (releasesProblem !== undefined) return { kind: 'unreadable', why: `${releasesProblem}; self-deploys: none succeeded` };
  const sawWholeHistory = entries.length < RECENT_LIMIT && summaries.length === entries.length;
  return sawWholeHistory ? { kind: 'first_release' } : { kind: 'unreadable', why: 'releases: none records a commit; self-deploys: no readable one succeeded, and there may be more' };
}

export async function runningCommit(connection: KegConnection, fetchFn: typeof fetch): Promise<string | undefined> {
  try {
    const live = await liveReleaseCommit(connection, fetchFn);
    if (live !== undefined) return live;
  } catch {}
  return lastSucceededCommit(await listRecentSelfDeploys(connection, fetchFn));
}

export function refusalReason(error: unknown): string {
  if (error instanceof KegError) return error.code ?? `HTTP ${error.status}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export interface SelfDeployStatus {
  id: string;
  state: string;
  workbench_task_id: string | null;
  commit_sha: string | null;
  created_at: number | null;
  release_id: string | null;
  watch_result: string | null;
  watch_reason: string | null;
  error: string | null;
  code: string | null;
  description?: string | null;
  looser_rule?: string | null;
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
    ...('description' in payload ? { description: stringOrNull(payload['description']) } : {}),
    ...('looser_rule' in payload ? { looser_rule: stringOrNull(payload['looser_rule']) } : {}),
  };
}

const ROLLED_BACK_STATE = 'rolled_back';
const PASSED_WATCH = 'passed';
const SUPERSEDED_STATE = 'superseded';

export interface KegOutcome {
  state: string;
  watchResult: string | null;
  description?: string | null | undefined;
}

export function kegTellsItself({ state, watchResult, description }: KegOutcome): boolean {
  if (description === undefined) return false;
  if (state === SUPERSEDED_STATE) return watchResult === SUPERSEDED_STATE;
  return state === ROLLED_BACK_STATE && watchResult !== null && watchResult !== PASSED_WATCH;
}

export async function getSelfDeploy(connection: KegConnection, id: string, fetchFn: typeof fetch): Promise<SelfDeployStatus> {
  if (!SELF_DEPLOY_ID_PATTERN.test(id)) throw new Error('invalid self_deploy_id');
  const send = createKegRequester(connection.kegUrl, connection.agent, fetchFn);
  return parseStatus(await send({ method: 'GET', path: `${SELF_DEPLOYS_PATH}/${id}`, token: connection.token }));
}
