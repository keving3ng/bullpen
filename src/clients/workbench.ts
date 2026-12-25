import type { UsageRowPoster } from '../usage/usage-rows.js';
import { kevinQuestionBody } from '../blockers/format.js';
import type { KevinQuestion } from '../blockers/format.js';
import { isRecord } from '../errors.js';
import { sleep } from '../async.js';

export interface WorkbenchTicket {
  id: string;
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  status: string;
  version: number;
  labels: string[];
  labelsUnreadable?: true;
  /** Workbench P0–P3 (0 is most urgent); missing or malformed reads as DEFAULT_PRIORITY. */
  priority: number;
  /** Workbench `created_by` (the agent or human that created the ticket); '' when missing. */
  createdBy: string;
  /**
   * Workbench `created_by_authenticated` (BENCH-85): true only when Workbench authenticated the creator; anything else
   * (false, missing, not a boolean) is false. Optional so hand-built tickets read as unauthenticated.
   */
  createdByAuthenticated?: boolean;
  /** Epoch seconds (Workbench `created_at`); undefined or 0 when missing. */
  createdAt?: number;
  /** Upper-case ids of dependencies not yet done (Workbench `blocked_by`); Workbench refuses a claim while any remain. Undefined reads as none. */
  blockedBy?: string[];
  /** Upper-case ids this ticket depends on, done or not (Workbench `depends_on`). Undefined reads as none. */
  dependsOn?: string[];
  /** BULLPEN-156: upper-case Workbench `parent_id`; Workbench refuses to claim a parent while a subticket is unfinished. */
  parentId?: string;
  /** True while a claim lease is live (Workbench `claim_active`); Workbench refuses another claim. Optional on hand-built tickets. */
  claimActive?: boolean;
  /**
   * True when the task's content came from outside Kevin: its Workbench `source` has `external: true`, or
   * it was imported from a GitHub repository other than Kevin's private intake repo (`source.source: 'github'`).
   * Optional so hand-built tickets read as not external.
   */
  externalSource?: boolean;
  /** BULLPEN-71: Workbench `complexity` when it is an integer; undefined when missing or malformed. */
  complexity?: number;
  /** BULLPEN-71: Workbench `model_selection.implementation_model` when it is a non-empty string. */
  implementationModel?: string;
}

/** A listed task with the fields triage needs on top of WorkbenchTicket. */
export interface WorkbenchTaskDetail extends WorkbenchTicket {
  /** Epoch seconds (Workbench `created_at`); 0 when missing. */
  createdAt: number;
  claimActive: boolean;
  /** Workbench `work_type`; '' when missing. */
  workType: string;
  /** Upper-case ids this task depends on (Workbench `depends_on`). */
  dependsOn: string[];
  externalSource: boolean;
  /**
   * The listed task's blocker when the listing carries one (BULLPEN-66): null when the listing says none, undefined
   * when the listing has no `blocker` field (then only GET /api/tasks/{id} tells).
   */
  listedBlocker?: TicketBlocker | null;
}

/** A task's structured blocker, as far as triage needs it (Workbench `blocker.cause` and `blocker.reason`). */
export interface TicketBlocker {
  cause: string;
  reason: string;
  /** Workbench `blocker.resolution.owner` (who resolves it: agent, user, ...); undefined when missing. */
  resolutionOwner?: string;
  /** Workbench `blocker.resolution.task_id` (the ticket this one waits on), upper-case; undefined when missing. */
  resolutionTaskId?: string;
  /** Workbench `blocker.resolution.action`; undefined when missing (BULLPEN-163: the release job closes only release waits). */
  resolutionAction?: string;
}

/** A ticket with its current blocker (undefined when it has none). */
export interface TicketState {
  ticket: WorkbenchTicket;
  blocker: TicketBlocker | undefined;
  /** Workbench `claim_active`: a claim lease is live. Undefined (hand-built states) reads as unknown. */
  claimActive?: boolean;
  /** BULLPEN-188: Workbench `claim_owner`, the agent holding the claim; undefined when unclaimed or not sent. */
  claimOwner?: string;
}

/** One comment on a task (a Workbench `comment` event). */
export interface WorkbenchComment {
  actor: string;
  body: string;
}

/** Workbench project status (BENCH-124): only an `active` project is worked; `paused` and `archived` are left alone. */
export type WorkbenchProjectStatus = 'active' | 'paused' | 'archived';

export interface WorkbenchProject {
  id: string;
  name: string;
  /** A missing or unknown status reads as active, so an older Workbench changes nothing. */
  status: WorkbenchProjectStatus;
}

/** The code of the 409 a claim gets in a paused project. */
export const PROJECT_PAUSED_CODE = 'project_paused';

/** Whether this is Workbench refusing a claim because the ticket's project is paused. */
export function isProjectPausedError(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === HTTP_CONFLICT && error.code === PROJECT_PAUSED_CODE;
}

/** Status filter of GET /api/tasks: one status, or `active` (every status but done and cancelled). */
export type TaskListStatus = 'needs_spec' | 'active';

export interface CreateTicketInput {
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  labels: string[];
  status: 'needs_spec' | 'ready';
  idempotencyKey: string;
  /** Workbench priority 0 (highest) to 3; omitted: Workbench's default. */
  priority?: number;
  /** Ticket ids this one waits for. */
  dependsOn?: string[];
  /** Workbench provenance. `external: true` keeps the ticket from being worked until Kevin says so (triage, dispatch). */
  source?: { external: true; source: string };
}

export interface CreateDocumentInput {
  projectId: string;
  kind: 'proposal';
  title: string;
  content: string;
}

/** A stored Workbench document version; `version` and `revision` are what a review action must name. */
export interface WorkbenchDocumentRef {
  id: string;
  version: number;
  revision: number;
}

export interface WorkbenchClientOptions {
  baseUrl: string;
  agent: string;
  fetch: typeof fetch;
  /**
   * Bullpen's Workbench token (BENCH-85, OpenBao `workbench-token`), sent as `Authorization: Bearer` on every
   * request. Undefined or empty: no Authorization header (Workbench auth `off`/`warn` accepts that).
   */
  token?: string;
  /**
   * BULLPEN-214: waits before each retry of a read or a claim that could not reach Workbench (a timeout or network
   * error); its length is the number of retries. Default WORKBENCH_RETRY_DELAYS_MS.
   */
  retryDelaysMs?: readonly number[];
}

/**
 * BULLPEN-214: a read or claim that could not reach Workbench is tried twice more, after 2 s and then 5 s, so the
 * budget is three tries (at most 3 × REQUEST_TIMEOUT_MS + 7 s). A claim is retried only while Workbench still shows
 * the ticket Ready and unclaimed. A ticket create is retried with its idempotency key (LEON-RETRY-1), also on a 502 or 503 (LEON-RETRY-3); other writes are not.
 */
export const WORKBENCH_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

/** BULLPEN-214: the request never reached Workbench or got no answer in time (status 0, code `unavailable`). */
export function isWorkbenchUnreachable(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === STATUS_UNREACHABLE;
}

const GATEWAY_DOWN_STATUSES: readonly number[] = [502, 503];

function isCreateRetryable(error: unknown): boolean {
  if (isWorkbenchUnreachable(error)) return true;
  return error instanceof WorkbenchError && GATEWAY_DOWN_STATUSES.includes(error.status);
}

export interface WorkbenchClient {
  listReady(projectId: string): Promise<WorkbenchTicket[]>;
  /** GET /api/projects: every Workbench project. */
  listProjects(): Promise<WorkbenchProject[]>;
  /** GET /api/tasks for one project and status filter, every page (Workbench order: priority, then age). */
  listTasks(projectId: string, status: TaskListStatus): Promise<WorkbenchTaskDetail[]>;
  /** GET /api/tasks/{id}: the ticket and its current blocker. */
  getTicketState(id: string): Promise<TicketState>;
  /** The task's latest `limit` comments, oldest first (from GET /api/tasks/{id}, whose `events` include comments). */
  listComments(id: string, limit: number): Promise<WorkbenchComment[]>;
  getTicket(id: string): Promise<WorkbenchTicket>;
  createTicket(input: CreateTicketInput): Promise<WorkbenchTicket>;
  updateTicket(id: string, version: number, patch: Record<string, unknown>, claimToken?: string): Promise<WorkbenchTicket>;
  /** `reason`: BULLPEN-188, Workbench's recovery of a claim whose lease ended (required unless the same agent resumes it). */
  claim(id: string, leaseSeconds: number, reason?: string): Promise<{ claimToken: string; ticket: WorkbenchTicket }>;
  heartbeat(id: string, claimToken: string): Promise<void>;
  /** Releases the claim: back to Ready, or to blocked when a `blocker` is given. */
  release(id: string, claimToken: string, reason: string, blocker?: Record<string, unknown>): Promise<void>;
  comment(id: string, body: string): Promise<void>;
  /** POST /api/documents. */
  createDocument(input: CreateDocumentInput): Promise<WorkbenchDocumentRef>;
  /**
   * Submits a document version (POST /api/documents/{id}/reviews, action submit). Kevin reviews it unless
   * `routine` is true, which publishes it without review; only a document that asks Kevin nothing may set it.
   */
  submitDocument(id: string, version: number, revision: number, options?: { routine?: boolean }): Promise<void>;
}

export class WorkbenchError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'WorkbenchError';
    this.status = status;
    this.code = code;
  }
}

const HTTP_CONFLICT = 409;
const REQUEST_TIMEOUT_MS = 15_000;
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 3;
const DEFAULT_PRIORITY = 2;
const STATUS_UNREACHABLE = 0;
const STATUS_CONFLICT = 409;
const STATUS_BAD_RESPONSE = 502;
/** Workbench's largest page for GET /api/tasks. */
const TASK_PAGE_SIZE = 500;
/** Stops paging a runaway listing: 20 pages of 500 is far beyond any real project. */
const MAX_TASK_PAGES = 20;

type JsonRecord = Record<string, unknown>;

function stringField(record: JsonRecord, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

function priorityField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_PRIORITY;
  return value >= MIN_PRIORITY && value <= MAX_PRIORITY ? value : DEFAULT_PRIORITY;
}

function ticketFromJson(raw: unknown): WorkbenchTicket {
  if (!isRecord(raw)) {
    throw new WorkbenchError('workbench returned a non-object ticket', STATUS_BAD_RESPONSE);
  }
  const version = raw['version'];
  const labels = raw['labels'];
  return {
    id: stringField(raw, 'id'),
    projectId: stringField(raw, 'project_id'),
    title: stringField(raw, 'title'),
    description: stringField(raw, 'description'),
    acceptance: stringField(raw, 'acceptance'),
    status: stringField(raw, 'status'),
    version: typeof version === 'number' ? version : 0,
    ...(!Array.isArray(labels) || labels.some((value) => typeof value !== 'string') ? { labelsUnreadable: true as const } : {}),
    labels: Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [],
    priority: priorityField(raw['priority']),
    createdBy: stringField(raw, 'created_by'),
    createdByAuthenticated: raw['created_by_authenticated'] === true,
    createdAt: epochSecondsField(raw['created_at']),
    blockedBy: stringList(raw['blocked_by']).map((id) => id.toUpperCase()),
    dependsOn: stringList(raw['depends_on']).map((id) => id.toUpperCase()),
    ...claimabilityFields(raw),
    externalSource: isExternalSource(raw['source']),
    ...modelFields(raw),
  };
}

/** BULLPEN-156: only fields that are present, so a payload without them reads as claimable as before. */
function claimabilityFields(raw: JsonRecord): Pick<WorkbenchTicket, 'parentId' | 'claimActive'> {
  const parent = raw['parent_id'];
  return {
    ...(typeof parent === 'string' && parent.trim() !== '' ? { parentId: parent.trim().toUpperCase() } : {}),
    ...(raw['claim_active'] === true ? { claimActive: true } : {}),
  };
}

/** Only fields that are present: a ticket without them reads exactly as before BULLPEN-71. */
function modelFields(raw: JsonRecord): Pick<WorkbenchTicket, 'complexity' | 'implementationModel'> {
  const complexity = raw['complexity'];
  const selection = raw['model_selection'];
  const model = isRecord(selection) ? selection['implementation_model'] : undefined;
  return {
    ...(typeof complexity === 'number' && Number.isInteger(complexity) ? { complexity } : {}),
    ...(typeof model === 'string' && model.trim() !== '' ? { implementationModel: model.trim() } : {}),
  };
}

/** A number above this is taken as epoch milliseconds, not seconds (year 5138 in seconds). */
const MAX_EPOCH_SECONDS = 1e11;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Epoch seconds from a positive number (seconds, or milliseconds when above MAX_EPOCH_SECONDS) or an ISO 8601
 * string; undefined when missing, non-positive or malformed. The one parser for Workbench times (created_at,
 * authenticated_since), so both sides of the BENCH-85 cutover comparison read the same way.
 */
export function epochSecondsField(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value > MAX_EPOCH_SECONDS ? value / 1000 : value;
  }
  // An ISO string must name its zone (Z or ±hh:mm): Date.parse reads a zoneless one as host-local time.
  if (typeof value !== 'string' || !ISO_WITH_ZONE.test(value.trim())) return undefined;
  const ms = Date.parse(value.trim());
  return Number.isNaN(ms) || ms <= 0 ? undefined : ms / 1000;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function taskDetailFromJson(raw: unknown): WorkbenchTaskDetail {
  const ticket = ticketFromJson(raw);
  const record = isRecord(raw) ? raw : {};
  return {
    ...ticket,
    createdAt: ticket.createdAt ?? 0,
    claimActive: ticket.claimActive === true,
    workType: stringField(record, 'work_type'),
    dependsOn: stringList(record['depends_on']).map((id) => id.toUpperCase()),
    externalSource: isExternalSource(record['source']),
    ...(Object.hasOwn(record, 'blocker') ? { listedBlocker: blockerFromJson(record['blocker']) ?? null } : {}),
  };
}

const GITHUB_SOURCE = 'github';
/** Kevin's private intake repo, where he files his own ideas: Workbench intake imports from it (intake.py). */
export const TRUSTED_GITHUB_INTAKE_REPOSITORIES: readonly string[] = ['keving3ng/workbench-intake'];

function isUntrustedGithubSource(source: Record<string, unknown>): boolean {
  if (source['source'] !== GITHUB_SOURCE) return false;
  const repository = source['repository'];
  return typeof repository !== 'string' || !TRUSTED_GITHUB_INTAKE_REPOSITORIES.includes(repository);
}

function isExternalSource(source: unknown): boolean {
  if (!isRecord(source)) return false;
  return source['external'] === true || isUntrustedGithubSource(source);
}

const COMMENT_EVENT_KIND = 'comment';

function blockerFromJson(raw: unknown): TicketBlocker | undefined {
  if (!isRecord(raw)) return undefined;
  const blocker: TicketBlocker = { cause: stringField(raw, 'cause'), reason: stringField(raw, 'reason') };
  const resolution = raw['resolution'];
  if (isRecord(resolution)) {
    const owner = stringField(resolution, 'owner');
    const taskId = stringField(resolution, 'task_id').trim();
    if (owner !== '') blocker.resolutionOwner = owner;
    if (taskId !== '') blocker.resolutionTaskId = taskId.toUpperCase();
    const action = stringField(resolution, 'action');
    if (action !== '') blocker.resolutionAction = action;
  }
  return blocker;
}

function ticketStateFromJson(raw: unknown): TicketState {
  const claimActive = isRecord(raw) && raw['claim_active'] === true;
  const owner = isRecord(raw) ? stringField(raw, 'claim_owner') : '';
  return {
    ticket: ticketFromJson(raw), blocker: blockerFromJson(isRecord(raw) ? raw['blocker'] : undefined), claimActive,
    ...(owner === '' ? {} : { claimOwner: owner }),
  };
}

function commentsFromTaskJson(raw: unknown): WorkbenchComment[] {
  const events = isRecord(raw) ? raw['events'] : undefined;
  if (!Array.isArray(events)) throw new WorkbenchError('workbench task detail missing events', STATUS_BAD_RESPONSE);
  return events
    .filter((event): event is JsonRecord => isRecord(event) && event['kind'] === COMMENT_EVENT_KIND)
    .map((event) => ({ actor: stringField(event, 'actor'), body: stringField(event, 'body') }));
}

function projectFromJson(raw: unknown): WorkbenchProject {
  if (!isRecord(raw)) throw new WorkbenchError('workbench returned a non-object project', STATUS_BAD_RESPONSE);
  const id = stringField(raw, 'id');
  if (id === '') throw new WorkbenchError('workbench project had no id', STATUS_BAD_RESPONSE);
  const status = raw['status'];
  return { id, name: stringField(raw, 'name'), status: status === 'paused' || status === 'archived' ? status : 'active' };
}

function itemsOf(payload: unknown, what: string): unknown[] {
  const items = isRecord(payload) ? payload['items'] : undefined;
  if (!Array.isArray(items)) throw new WorkbenchError(`workbench ${what} list missing items`, STATUS_BAD_RESPONSE);
  return items;
}

function createTicketBody(input: CreateTicketInput): JsonRecord {
  const body: JsonRecord = {
    project_id: input.projectId,
    title: input.title,
    description: input.description,
    acceptance: input.acceptance,
    labels: input.labels,
    status: input.status,
    idempotency_key: input.idempotencyKey,
  };
  if (input.priority !== undefined) body['priority'] = input.priority;
  if (input.dependsOn !== undefined) body['depends_on'] = input.dependsOn;
  if (input.source !== undefined) body['source'] = input.source;
  return body;
}

function documentRefFromJson(raw: unknown): WorkbenchDocumentRef {
  if (!isRecord(raw)) throw new WorkbenchError('workbench returned a non-object document', STATUS_BAD_RESPONSE);
  const { id, version, revision } = raw;
  if (typeof id !== 'string' || id === '' || typeof version !== 'number' || typeof revision !== 'number') {
    throw new WorkbenchError('workbench document response had no id, version or revision', STATUS_BAD_RESPONSE);
  }
  return { id, version, revision };
}

function errorFromResponse(status: number, payload: unknown): WorkbenchError {
  const message = isRecord(payload) && typeof payload['error'] === 'string' ? payload['error'] : `workbench HTTP ${status}`;
  const code = isRecord(payload) && typeof payload['code'] === 'string' ? payload['code'] : undefined;
  return new WorkbenchError(message, status, code);
}

/** Where Workbench's auth (bench-auth, BENCH-85) reports its mode and cutover. */
export const AUTH_INFO_PATH = '/api/auth/info';
/** BULLPEN-163 (BENCH-145): why a submission goes to Kevin's review; Bullpen submits only documents. */
const DOCUMENT_REVIEW_REASON = 'proposal_review';

/** One Workbench JSON request with Bullpen's headers; resolves to the parsed body of a 2xx, else rejects with a WorkbenchError. */
async function workbenchRequest(opts: WorkbenchClientOptions, method: string, path: string, body?: JsonRecord, claimToken?: string): Promise<unknown> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'X-Agent': opts.agent, 'Content-Type': 'application/json' };
  if (claimToken !== undefined) headers['X-Claim-Token'] = claimToken;
  if (opts.token !== undefined && opts.token !== '') headers['Authorization'] = `Bearer ${opts.token}`;
  let response: Response;
  try {
    response = await opts.fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new WorkbenchError(`workbench unreachable: ${method} ${path}: ${detail}`, STATUS_UNREACHABLE, 'unavailable');
  }
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw errorFromResponse(response.status, payload);
  return payload;
}

/**
 * GET /api/auth/info (BENCH-85): Workbench's auth mode and `authenticated_since` cutover, raw. Kept off WorkbenchClient
 * so the many client fakes need no new method; parsed by src/creator-auth.ts.
 */
export function createWorkbenchAuthInfoReader(opts: WorkbenchClientOptions): () => Promise<unknown> {
  return () => workbenchRequest(opts, 'GET', AUTH_INFO_PATH);
}

/** BULLPEN-140: one dispatch Bullpen performed, as Workbench's audit shows it (POST /api/tasks/{id}/dispatches). */
export interface DispatchRecord {
  runId: string;
  directiveId: number;
  model: string;
  trigger: 'auto' | 'tap';
  /** `failed` (with `reason`) is a start that did not happen, for example a failed claim. */
  outcome: 'started' | 'failed';
  reason?: string;
}

/** BULLPEN-140: the release receipt of a verified done (POST /api/tasks/{id}/delivery). */
export interface DeliveryRecord {
  commitSha: string;
  branch: string;
  healthStatus: 'healthy' | 'unhealthy' | 'unknown';
  releaseId?: string;
  liveUrl?: string;
  summary: string;
  evidence: string;
}

/**
 * The audit writes Workbench shows beside a run (BENCH-114). Kept off WorkbenchClient so the many client fakes need
 * no new method; the supervisor takes it as an optional dependency.
 */
export interface WorkbenchAudit {
  recordDispatch(ticketId: string, record: DispatchRecord): Promise<void>;
  /** Needs the run's active claim token. */
  recordDelivery(ticketId: string, claimToken: string, record: DeliveryRecord): Promise<void>;
}

const AUDIT_MACHINE = 'jonas';
const AUDIT_COORDINATOR = 'bullpen';
const AUDIT_EFFORT = 'medium';
const AUDIT_PHASE = 'implementation';

export function createWorkbenchAuditWriter(opts: WorkbenchClientOptions): WorkbenchAudit {
  const path = (id: string, suffix: string): string => `/api/tasks/${encodeURIComponent(id)}/${suffix}`;
  return {
    async recordDispatch(ticketId, record) {
      const body: JsonRecord = {
        machine: AUDIT_MACHINE, coordinator: AUDIT_COORDINATOR, model: record.model, effort: AUDIT_EFFORT, phase: AUDIT_PHASE,
        run_id: record.runId, directive: String(record.directiveId), trigger: record.trigger, outcome: record.outcome,
        ...(record.reason === undefined ? {} : { reason: record.reason }),
      };
      await workbenchRequest(opts, 'POST', path(ticketId, 'dispatches'), body);
    },
    async recordDelivery(ticketId, claimToken, record) {
      const body: JsonRecord = {
        commit_sha: record.commitSha, branch: record.branch, health_status: record.healthStatus, summary: record.summary, evidence: record.evidence,
        ...(record.releaseId === undefined ? {} : { release_id: record.releaseId }),
        ...(record.liveUrl === undefined ? {} : { live_url: record.liveUrl }),
      };
      await workbenchRequest(opts, 'POST', path(ticketId, 'delivery'), body, claimToken);
    },
  };
}

/** BULLPEN-201: records that these project commits are live (POST /api/live-releases; listed release writers only). */
export function createWorkbenchLiveRecorder(opts: WorkbenchClientOptions): LiveReleaseRecorder {
  return async ({ projectId, commitSha, releaseId, covers }) => {
    await workbenchRequest(opts, 'POST', '/api/live-releases', { project_id: projectId, commit_sha: commitSha, release_id: releaseId, covers });
  };
}

export type LiveReleaseRecorder = (record: { projectId: string; commitSha: string; releaseId: string; covers: readonly string[] }) => Promise<void>;

/** BULLPEN-222: one finished Bullpen run, as Workbench's POST /api/agent-runs records it. */
export interface AgentRunReport {
  runKey: string;
  taskId: string;
  turns: number;
  toolCalls: number;
  outcome: 'succeeded' | 'failed';
  durationSeconds: number;
  startedAt: number;
}

export interface WorkbenchRunReporter {
  /**
   * Posts one run. A report Workbench already holds (409) counts as recorded, so a retry never double counts. Other
   * failures throw.
   */
  report(report: AgentRunReport): Promise<void>;
}

/** BULLPEN-222: the run-report writer. Off WorkbenchClient so the client fakes need no new method. */
export function createWorkbenchRunReporter(opts: WorkbenchClientOptions): WorkbenchRunReporter {
  return {
    async report(report) {
      const body: JsonRecord = {
        run_key: report.runKey,
        task_id: report.taskId,
        turns: report.turns,
        tool_calls: report.toolCalls,
        outcome: report.outcome,
        duration_seconds: report.durationSeconds,
        started_at: report.startedAt,
      };
      try {
        await workbenchRequest(opts, 'POST', '/api/agent-runs', body);
      } catch (error) {
        if (error instanceof WorkbenchError && error.status === HTTP_CONFLICT) return;
        throw error;
      }
    },
  };
}

/** A row Workbench read and will never take (bad shape, too large). A 404 is not one: the endpoint may not be live yet. */
const USAGE_ROW_REFUSALS = new Set([400, 413, 422]);

/**
 * BULLPEN-219: the Claude usage row writer (POST /api/usage-rows, Workbench's BENCH-237 receiver). Off WorkbenchClient
 * so the client fakes need no new method. An unmeasured count or cost goes as null (Workbench keeps it unknown, and a
 * later post of the same key fills it: 200); quality flags go only when there are some, so a later post can still add them.
 * The run, attempt and per-model detail stay in Bullpen's table: the receiver has no field for them.
 */
export function createWorkbenchUsageRowPoster(opts: WorkbenchClientOptions): UsageRowPoster {
  return {
    async post(row) {
      const body: JsonRecord = {
        idempotency_key: row.key,
        session_id: row.sessionId,
        task_id: row.ticketId,
        source: row.source,
        machine: AUDIT_MACHINE,
        model: row.model,
        input_tokens: row.inputTokens,
        output_tokens: row.outputTokens,
        cache_read_input_tokens: row.cacheReadTokens,
        cache_creation_input_tokens: row.cacheWriteTokens,
        estimated_cost_usd: row.estimatedCostUsd,
        quality_flags: row.flags.length === 0 ? null : row.flags,
        recorded_at: row.recordedAt,
      };
      try {
        await workbenchRequest(opts, 'POST', '/api/usage-rows', body);
      } catch (error) {
        if (!(error instanceof WorkbenchError)) throw error;
        // The key is already held: a retry or a second report of the same session and ticket, never counted twice.
        if (error.status === HTTP_CONFLICT) return 'taken';
        // Workbench read the row and said no: sending it again gets the same answer, so it must not hold up the rest.
        if (USAGE_ROW_REFUSALS.has(error.status)) return 'refused';
        throw error;
      }
      return 'taken';
    },
  };
}

/** Workbench's largest page of GET /api/events. */
const EVENT_PAGE_SIZE = 500;
/** Stops paging a runaway event log: 400 pages is 200,000 events. */
const MAX_EVENT_PAGES = 400;

/** BULLPEN-96: the raw reads behind the history feed. Off WorkbenchClient for the same reason as the auth info reader. */
export interface WorkbenchHistoryReader {
  /** Every done task, every page, as Workbench returns it. */
  listDoneTasks(): Promise<unknown[]>;
  /** The whole event log, oldest first. */
  listEvents(): Promise<unknown[]>;
}

export function createWorkbenchHistoryReader(opts: WorkbenchClientOptions): WorkbenchHistoryReader {
  return {
    async listDoneTasks() {
      const tasks: unknown[] = [];
      for (let page = 0; page < MAX_TASK_PAGES; page += 1) {
        const query = new URLSearchParams({ status: 'done', limit: String(TASK_PAGE_SIZE), offset: String(page * TASK_PAGE_SIZE) });
        const items = itemsOf(await workbenchRequest(opts, 'GET', `/api/tasks?${query.toString()}`), 'task');
        tasks.push(...items);
        if (items.length < TASK_PAGE_SIZE) return tasks;
      }
      throw new WorkbenchError(`workbench done task list exceeded ${MAX_TASK_PAGES} pages`, STATUS_BAD_RESPONSE);
    },
    async listEvents() {
      const events: unknown[] = [];
      let after = 0;
      for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
        const payload = await workbenchRequest(opts, 'GET', `/api/events?after=${after}&limit=${EVENT_PAGE_SIZE}`);
        const items = itemsOf(payload, 'event');
        events.push(...items);
        // BULLPEN-297: Workbench says whether another page follows; a short page does not mean the log ended.
        const more = isRecord(payload) ? payload['more'] : undefined;
        if (typeof more !== 'boolean') throw new WorkbenchError('workbench event page did not say whether more follow', STATUS_BAD_RESPONSE);
        if (!more) return events;
        const next = isRecord(payload) ? payload['next_cursor'] : undefined;
        if (typeof next !== 'number' || next <= after) throw new WorkbenchError('workbench event page had no next cursor', STATUS_BAD_RESPONSE);
        after = next;
      }
      throw new WorkbenchError(`workbench event log exceeded ${MAX_EVENT_PAGES} pages`, STATUS_BAD_RESPONSE);
    },
  };
}

export function createWorkbenchClient(opts: WorkbenchClientOptions): WorkbenchClient {
  const request = (method: string, path: string, body?: JsonRecord, claimToken?: string): Promise<unknown> =>
    workbenchRequest(opts, method, path, body, claimToken);
  /** BULLPEN-214: a GET (or a keyed ticket create) retried with backoff while `isRetryable` holds; any other answer is final. */
  const retried = async (method: string, path: string, body?: JsonRecord, isRetryable = isWorkbenchUnreachable): Promise<unknown> => {
    for (const delay of opts.retryDelaysMs ?? WORKBENCH_RETRY_DELAYS_MS) {
      const outcome = await request(method, path, body).then((payload) => ({ payload }), (error: unknown) => ({ error }));
      if (!('error' in outcome)) return outcome.payload;
      if (!isRetryable(outcome.error)) throw outcome.error;
      await sleep(delay);
    }
    return request(method, path, body);
  };
  /**
   * BULLPEN-214: a claim that could not reach Workbench is retried with the same backoff, but only after Workbench
   * shows the ticket still Ready and unclaimed: a claim that landed but lost its answer already holds the lease, so a
   * blind retry would be refused (409). When the check fails or shows a claim, the timeout is final.
   */
  const claimRetried = async (id: string, leaseSeconds: number, reason: string | undefined): Promise<unknown> => {
    const body = reason === undefined ? { lease_seconds: leaseSeconds } : { lease_seconds: leaseSeconds, reason };
    const post = (): Promise<unknown> => request('POST', `${taskPath(id)}/claim`, body);
    // BULLPEN-236: once an answer was lost, a refusal on a later try may be the first try landing late (the ticket
    // now shows claimed by us, with no token). That is reported as unreachable, so the caller takes the recovery route.
    let answerLost: Error | undefined;
    const refusedAfterLoss = (error: unknown): unknown => {
      // Only a conflict on the claim itself can mean the first try landed; a paused project or another refusal is its own answer.
      const conflict = error instanceof WorkbenchError && error.status === STATUS_CONFLICT && error.code !== PROJECT_PAUSED_CODE;
      if (answerLost === undefined || isWorkbenchUnreachable(error) || !conflict) return error;
      const detail = error instanceof Error ? error.message : String(error);
      return new WorkbenchError(`workbench claim may have landed after a lost answer (${answerLost.message}): ${detail}`, STATUS_UNREACHABLE, 'unavailable');
    };
    for (const delay of opts.retryDelaysMs ?? WORKBENCH_RETRY_DELAYS_MS) {
      const outcome = await post().then((payload) => ({ payload }), (error: unknown) => ({ error }));
      if (!('error' in outcome)) return outcome.payload;
      if (!isWorkbenchUnreachable(outcome.error)) throw refusedAfterLoss(outcome.error);
      answerLost = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      await sleep(delay);
      if (!(await stillClaimable(id))) throw outcome.error;
    }
    return post().catch((error: unknown) => {
      throw refusedAfterLoss(error);
    });
  };
  const stillClaimable = async (id: string): Promise<boolean> => {
    const state = await request('GET', taskPath(id)).then(ticketStateFromJson, () => undefined);
    return state !== undefined && state.claimActive !== true && state.ticket.status === 'ready';
  };

  /** Every page of a project's tasks in one status, as Workbench returns them. */
  const listTaskPages = async (projectId: string, status: string): Promise<unknown[]> => {
    const tasks: unknown[] = [];
    for (let page = 0; page < MAX_TASK_PAGES; page += 1) {
      const query = new URLSearchParams({
        project_id: projectId, status, limit: String(TASK_PAGE_SIZE), offset: String(page * TASK_PAGE_SIZE),
      });
      const items = itemsOf(await retried('GET', `/api/tasks?${query.toString()}`), 'task');
      tasks.push(...items);
      if (items.length < TASK_PAGE_SIZE) return tasks;
    }
    throw new WorkbenchError(`workbench task list for ${projectId} exceeded ${MAX_TASK_PAGES} pages`, STATUS_BAD_RESPONSE);
  };

  const taskPath = (id: string): string => `/api/tasks/${encodeURIComponent(id)}`;
  const documentPath = (id: string): string => `/api/documents/${encodeURIComponent(id)}`;

  return {
    async listReady(projectId) {
      // BULLPEN-PICK-1: every page; Workbench returns 100 tasks when no limit is given, so later Ready tickets were never offered.
      return (await listTaskPages(projectId, 'ready')).map(ticketFromJson);
    },
    async listProjects() {
      return itemsOf(await retried('GET', '/api/projects'), 'project').map(projectFromJson);
    },
    async listTasks(projectId, status) {
      return (await listTaskPages(projectId, status)).map(taskDetailFromJson);
    },
    async getTicketState(id) {
      return ticketStateFromJson(await retried('GET', taskPath(id)));
    },
    async listComments(id, limit) {
      const comments = commentsFromTaskJson(await retried('GET', taskPath(id)));
      return limit <= 0 ? [] : comments.slice(-limit);
    },
    async getTicket(id) {
      return ticketFromJson(await retried('GET', taskPath(id)));
    },
    async createTicket(input) {
      // BULLPEN (release review, 24 Dec 2026): a create without an idempotency key is never retried, since a retry may file a second ticket.
      const keyed = input.idempotencyKey !== undefined && input.idempotencyKey !== '';
      return ticketFromJson(await retried('POST', '/api/tasks', createTicketBody(input), keyed ? isCreateRetryable : () => false));
    },
    async updateTicket(id, version, patch, claimToken) {
      return ticketFromJson(await request('PATCH', taskPath(id), { ...patch, version }, claimToken));
    },
    async claim(id, leaseSeconds, reason) {
      const payload = await claimRetried(id, leaseSeconds, reason);
      const claimToken = isRecord(payload) ? payload['claim_token'] : undefined;
      if (typeof claimToken !== 'string' || claimToken === '') {
        throw new WorkbenchError('workbench claim response had no claim_token', STATUS_BAD_RESPONSE);
      }
      return { claimToken, ticket: ticketFromJson(payload) };
    },
    async heartbeat(id, claimToken) {
      await request('POST', `${taskPath(id)}/heartbeat`, {}, claimToken);
    },
    async release(id, claimToken, reason, blocker) {
      const body = blocker === undefined ? { reason } : { reason, to_status: 'blocked', blocker };
      await request('POST', `${taskPath(id)}/release`, body, claimToken);
    },
    async comment(id, body) {
      await request('POST', `${taskPath(id)}/comments`, { body });
    },
    async createDocument(input) {
      const body = { project_id: input.projectId, kind: input.kind, title: input.title, content: input.content };
      return documentRefFromJson(await request('POST', '/api/documents', body));
    },
    async submitDocument(id, version, revision, options) {
      // BULLPEN-163 (BENCH-145): a document Bullpen submits names its review reason; BENCH-255 lets a
      // routine document (no decision for Kevin) publish without review instead.
      const body = { action: 'submit', version, revision, review_reason: DOCUMENT_REVIEW_REASON };
      await request('POST', `${documentPath(id)}/reviews`, options?.routine === true ? { ...body, routine: true } : body);
    },
  };
}

/** BULLPEN-220: one open Boardroom Ask as Workbench lists it (GET /api/boardroom/asks). */
export interface OpenBoardroomAsk {
  id: string;
  version: number;
  what: string;
  why: string;
  defaultAction: string;
  deadline: number;
}

export type BoardroomApproval = 'approved' | 'refused';

export interface WorkbenchAskClient {
  listOpenAsks(): Promise<OpenBoardroomAsk[]>;
  /**
   * Approves an Ask for a press from Kevin's Telegram id (the approve-only token). A version that changed, expired or was
   * already resolved differently (409) is 'refused': nothing was approved. Other failures throw.
   */
  approveAsk(askId: string, version: number, telegramUserId: string): Promise<BoardroomApproval>;
}

function askOfRecord(record: unknown): OpenBoardroomAsk | undefined {
  if (!isRecord(record) || typeof record['id'] !== 'string' || !isRecord(record['body'])) return undefined;
  const body = record['body'];
  if (typeof body['version'] !== 'number' || typeof body['deadline'] !== 'number') return undefined;
  return {
    id: record['id'],
    version: body['version'],
    what: String(body['what'] ?? ''),
    why: String(body['why'] ?? ''),
    defaultAction: String(body['default_action'] ?? ''),
    deadline: body['deadline'],
  };
}

/** BULLPEN-220: the Ask client, built with the approve-only token. Off WorkbenchClient like the run reporter. */
export function createWorkbenchAskClient(opts: WorkbenchClientOptions): WorkbenchAskClient {
  return {
    async listOpenAsks() {
      const payload = await workbenchRequest(opts, 'GET', '/api/boardroom/asks');
      const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
      return items.map(askOfRecord).filter((ask): ask is OpenBoardroomAsk => ask !== undefined);
    },
    async approveAsk(askId, version, telegramUserId) {
      try {
        await workbenchRequest(opts, 'POST', `/api/boardroom/asks/${encodeURIComponent(askId)}/resolve`, {
          version,
          outcome: 'approved',
          telegram_user_id: telegramUserId,
        });
        return 'approved';
      } catch (error) {
        if (error instanceof WorkbenchError && error.status === HTTP_CONFLICT) return 'refused';
        throw error;
      }
    },
  };
}

/** A question for Kevin, filed under the ticket's claim (Workbench POST /api/boardroom/questions). Off WorkbenchClient, like the ask client. */
export interface WorkbenchQuestionClient {
  fileQuestion(id: string, claimToken: string, question: KevinQuestion): Promise<void>;
}

export function createWorkbenchQuestionClient(opts: WorkbenchClientOptions): WorkbenchQuestionClient {
  return {
    async fileQuestion(id, claimToken, question) {
      await workbenchRequest(opts, 'POST', '/api/boardroom/questions', kevinQuestionBody(id, question, claimToken));
    },
  };
}
