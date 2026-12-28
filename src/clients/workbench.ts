import type { ModelTokens, UsageRow, UsageRowPoster } from '../usage/usage-rows.js';
import { effectPrefix, kevinQuestionBody } from '../blockers/format.js';
import type { KevinQuestion } from '../blockers/format.js';
import { isRecord } from '../errors.js';
import { conformingBlocker } from './conforming-blocker.js';
import { sleep } from '../async.js';
import { commentParts, commentPayload, rejoinParts, spokenWords } from './comment-parts.js';
import type { CommentShape } from './comment-parts.js';
import type { LandedTickets } from '../release/landed.js';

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
  kevinHeld?: true;
  priority: number;
  createdBy: string;
  createdByAuthenticated?: boolean;
  textEditedBy?: string;
  textEditedByAuthenticated?: boolean;
  createdAt?: number;
  blockedBy?: string[];
  dependsOn?: string[];
  parentId?: string;
  claimActive?: boolean;
  dispatchHold?: string;
  externalSource?: boolean;
  complexity?: number;
  implementationModel?: string;
  score?: number;
  workType?: string;
  decisions?: KevinDecision[];
  decisionsUnreadable?: boolean;
}

export interface KevinDecision {
  what: string;
  outcome: string;
}

export interface AskedTicket {
  title: string;
  description: string;
  acceptance: string;
  work_type: string;
  labels: string[];
}

export type ConfirmedTickets = Record<string, { commits: string[]; asked: AskedTicket }>;

export interface WorkbenchTaskDetail extends WorkbenchTicket {
  createdAt: number;
  claimActive: boolean;
  workType: string;
  dependsOn: string[];
  externalSource: boolean;
  listedBlocker?: TicketBlocker | null;
}

export interface TicketBlocker {
  cause: string;
  reason: string;
  resolutionOwner?: string;
  resolutionTaskId?: string;
  resolutionAction?: string;
  checkAfter?: Date;
}

export interface TicketState {
  ticket: WorkbenchTicket;
  blocker: TicketBlocker | undefined;
  claimActive?: boolean;
  claimOwner?: string;
  rawBlocker?: Record<string, unknown>;
  result?: string;
  retypedByAgent?: boolean;
}

export interface RecordedDecision {
  question: string;
  outcome: string;
}

export interface TicketInformation {
  actor: string;
  createdAt: number;
  authenticated: boolean;
}

export interface WorkbenchComment {
  actor: string;
  body: string;
  actorAuthenticated?: boolean;
  aside?: string;
  createdAt?: number;
  incomplete?: true;
  takeBackOnly?: true;
}

export type WorkbenchProjectStatus = 'active' | 'paused' | 'archived';

export interface WorkbenchProject {
  id: string;
  name: string;
  status: WorkbenchProjectStatus;
  repoUrl?: string;
}

export const PROJECT_PAUSED_CODE = 'project_paused';

export function isProjectPausedError(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === HTTP_CONFLICT && error.code === PROJECT_PAUSED_CODE;
}

export type TaskListStatus = 'needs_spec' | 'active';

export interface OwnerMessageRecord {
  messageId: number;
  sentAt?: string;
  text?: string;
  form: 'typed' | 'voice' | 'forwarded';
}

export interface CreateTicketInput {
  ownerMessage?: OwnerMessageRecord;
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  labels: string[];
  status: 'needs_spec' | 'ready';
  idempotencyKey: string;
  priority?: number;
  dependsOn?: string[];
  source?: { external: true; source: string };
}

export interface CreateDocumentInput {
  projectId: string;
  kind: 'proposal';
  title: string;
  content: string;
  task?: { id: string; claimToken: string };
}

export interface WorkbenchDocumentRef {
  id: string;
  version: number;
  revision: number;
}

export interface WorkbenchClientOptions {
  baseUrl: string;
  agent: string;
  fetch: typeof fetch;
  token?: string;
  retryDelaysMs?: readonly number[];
  waitUrl?: string;
  approveToken?: string;
  kevinTelegramId?: string;
}

export interface KevinHoldClient {
  place(id: string, reason: string, action: string): Promise<boolean>;
  lift(id: string, version: number): Promise<number>;
}

const HOLD_UNAVAILABLE_STATUSES: readonly number[] = [403, 404];

function isHoldUnavailable(error: unknown): boolean {
  return error instanceof WorkbenchError && HOLD_UNAVAILABLE_STATUSES.includes(error.status);
}

function isTransientFailure(error: unknown): boolean {
  return error instanceof WorkbenchError && (error.status === STATUS_UNREACHABLE || error.status >= STATUS_SERVER_ERRORS);
}

function kevinHoldClient(opts: WorkbenchClientOptions): KevinHoldClient | undefined {
  const { approveToken, kevinTelegramId } = opts;
  if (approveToken === undefined || kevinTelegramId === undefined) return undefined;
  const approved = { ...opts, token: approveToken };
  const post = (path: string, body: JsonRecord): Promise<unknown> =>
    retriedRequest(approved, () => workbenchRequest(approved, 'POST', path, { ...body, telegram_user_id: kevinTelegramId }), isTransientFailure);
  return {
    async place(id, reason, action) {
      try {
        await post('/api/boardroom/holds', { task_id: id, reason, action });
        return true;
      } catch (error) {
        console.warn(`${id}: Workbench did not record Kevin's hold: ${String(error)}`);
        return false;
      }
    },
    async lift(id, version) {
      try {
        return ticketFromJson(await post('/api/boardroom/holds/lift', { task_id: id, version })).version;
      } catch (error) {
        if (!isHoldUnavailable(error)) throw error;
        console.warn(`${id}: Workbench did not lift Kevin's hold: ${String(error)}`);
        return version;
      }
    },
  };
}

export const WORKBENCH_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

export function isWorkbenchUnreachable(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === STATUS_UNREACHABLE;
}

const GATEWAY_DOWN_STATUSES: readonly number[] = [502, 503];

function isCreateRetryable(error: unknown): boolean {
  if (isWorkbenchUnreachable(error)) return true;
  return error instanceof WorkbenchError && GATEWAY_DOWN_STATUSES.includes(error.status);
}

export interface WorkbenchClient {
  kevinHold?: KevinHoldClient;
  listReady(projectId: string): Promise<WorkbenchTicket[]>;
  listProjects(): Promise<WorkbenchProject[]>;
  listTasks(projectId: string, status: TaskListStatus): Promise<WorkbenchTaskDetail[]>;
  listBlocked(): Promise<WorkbenchTicket[]>;
  getTicketState(id: string): Promise<TicketState>;
  listComments(id: string, limit: number, options?: { refusedWrites?: boolean }): Promise<WorkbenchComment[]>;
  listDecisions?(id: string): Promise<RecordedDecision[]>;
  listInformation?(id: string): Promise<TicketInformation[]>;
  getTicket(id: string): Promise<WorkbenchTicket>;
  createTicket(input: CreateTicketInput): Promise<WorkbenchTicket>;
  updateTicket(id: string, version: number, patch: Record<string, unknown>, claimToken?: string): Promise<WorkbenchTicket>;
  claim(id: string, leaseSeconds: number, reason?: string): Promise<{ claimToken: string; ticket: WorkbenchTicket }>;
  heartbeat(id: string, claimToken: string): Promise<void>;
  release(id: string, claimToken: string, reason: string, blocker?: Record<string, unknown>): Promise<void>;
  comment(id: string, text: string, shape?: CommentShape): Promise<void>;
  createDocument(input: CreateDocumentInput): Promise<WorkbenchDocumentRef>;
  submitDocument(id: string, version: number, revision: number, options?: { routine?: boolean; claimToken?: string }): Promise<WorkbenchDocumentRef>;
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
const STATUS_SERVER_ERRORS = 500;
const STATUS_CONFLICT = 409;
const STATUS_BAD_RESPONSE = 502;
const TASK_PAGE_SIZE = 500;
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

const MAX_HOLD_REASON_CHARS = 200;
const UNEXPLAINED_HOLD_REASON = 'Workbench holds this ticket from dispatch';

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
    ...(isRecord(raw['kevin_hold']) ? { kevinHeld: true as const } : {}),
    priority: priorityField(raw['priority']),
    createdBy: stringField(raw, 'created_by'),
    createdByAuthenticated: raw['created_by_authenticated'] === true,
    ...editorFields(raw),
    createdAt: epochSecondsField(raw['created_at']),
    blockedBy: stringList(raw['blocked_by']).map((id) => id.toUpperCase()),
    dependsOn: stringList(raw['depends_on']).map((id) => id.toUpperCase()),
    ...claimabilityFields(raw),
    ...dispatchHoldField(raw['dispatch_hold']),
    externalSource: isExternalSource(raw['source']),
    ...modelFields(raw),
    ...scoreField(raw['score']),
    ...(typeof raw['work_type'] === 'string' ? { workType: raw['work_type'] } : {}),
    ...decisionsField(raw['decisions']),
  };
}

function decisionsField(value: unknown): Pick<WorkbenchTicket, 'decisions' | 'decisionsUnreadable'> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) return { decisionsUnreadable: true };
  const decisions = value.flatMap((item): KevinDecision[] =>
    isRecord(item) && typeof item['what'] === 'string' && typeof item['outcome'] === 'string' ? [{ what: item['what'], outcome: item['outcome'] }] : []);
  return {
    ...(decisions.length === 0 ? {} : { decisions }),
    ...(decisions.length === value.length ? {} : { decisionsUnreadable: true }),
  };
}

function singleTicketFromJson(raw: unknown): WorkbenchTicket {
  const ticket = ticketFromJson(raw);
  return isRecord(raw) && raw['decisions'] === undefined ? { ...ticket, decisionsUnreadable: true } : ticket;
}

function editorFields(raw: JsonRecord): Pick<WorkbenchTicket, 'textEditedBy' | 'textEditedByAuthenticated'> {
  const editor = raw['text_edited_by'];
  return {
    ...(typeof editor === 'string' ? { textEditedBy: editor } : {}),
    ...(raw['text_edited_by_authenticated'] === true ? { textEditedByAuthenticated: true } : {}),
  };
}

function dispatchHoldField(hold: unknown): Pick<WorkbenchTicket, 'dispatchHold'> {
  if (hold === undefined || hold === null) return {};
  const reason = isRecord(hold) && typeof hold['reason'] === 'string' ? hold['reason'].trim().slice(0, MAX_HOLD_REASON_CHARS) : '';
  return { dispatchHold: reason === '' ? UNEXPLAINED_HOLD_REASON : reason };
}

function scoreField(value: unknown): Pick<WorkbenchTicket, 'score'> {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? { score: value } : {};
}

function claimabilityFields(raw: JsonRecord): Pick<WorkbenchTicket, 'parentId' | 'claimActive'> {
  const parent = raw['parent_id'];
  return {
    ...(typeof parent === 'string' && parent.trim() !== '' ? { parentId: parent.trim().toUpperCase() } : {}),
    ...(raw['claim_active'] === true ? { claimActive: true } : {}),
  };
}

function modelFields(raw: JsonRecord): Pick<WorkbenchTicket, 'complexity' | 'implementationModel'> {
  const complexity = raw['complexity'];
  const selection = raw['model_selection'];
  const model = isRecord(selection) ? selection['implementation_model'] : undefined;
  return {
    ...(typeof complexity === 'number' && Number.isInteger(complexity) ? { complexity } : {}),
    ...(typeof model === 'string' && model.trim() !== '' ? { implementationModel: model.trim() } : {}),
  };
}

const MAX_EPOCH_SECONDS = 1e11;
const MS_PER_SECOND = 1000;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

export function epochSecondsField(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value > MAX_EPOCH_SECONDS ? value / 1000 : value;
  }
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

const COMMENT_EVENT_KINDS: ReadonlySet<unknown> = new Set(['comment', 'activity']);
const REFUSED_WRITE_PREFIX = 'Refused write: ';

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
  const checkAfter = raw['check_after'];
  if (typeof checkAfter === 'number') blocker.checkAfter = new Date(checkAfter * MS_PER_SECOND);
  return blocker;
}

const UPDATED_EVENT_KIND = 'updated';

function changesWorkType(event: unknown): boolean {
  if (!isRecord(event)) return true;
  if (event['kind'] !== UPDATED_EVENT_KIND) return false;
  const summarised: unknown = event['fields'];
  if (Array.isArray(summarised)) return summarised.includes('work_type');
  try {
    const changes: unknown = JSON.parse(stringField(event, 'body'));
    return !isRecord(changes) || Object.hasOwn(changes, 'work_type');
  } catch {
    return true;
  }
}

function isRetypedByAgent(raw: unknown): boolean {
  const events = isRecord(raw) ? raw['events'] : undefined;
  return !Array.isArray(events) || events.some(changesWorkType);
}

function ticketStateFromJson(raw: unknown): TicketState {
  const claimActive = isRecord(raw) && raw['claim_active'] === true;
  const owner = isRecord(raw) ? stringField(raw, 'claim_owner') : '';
  return {
    ticket: ticketFromJson(raw), blocker: blockerFromJson(isRecord(raw) ? raw['blocker'] : undefined), claimActive,
    retypedByAgent: isRetypedByAgent(raw),
    ...(owner === '' ? {} : { claimOwner: owner }),
    ...(isRecord(raw) && isRecord(raw['blocker']) ? { rawBlocker: raw['blocker'] } : {}),
    ...(isRecord(raw) ? { result: stringField(raw, 'result') } : {}),
  };
}

function decisionsFromTaskJson(raw: unknown): RecordedDecision[] {
  const decisions = isRecord(raw) ? raw['decisions'] : undefined;
  if (!Array.isArray(decisions)) throw new WorkbenchError('workbench task detail missing decisions', STATUS_BAD_RESPONSE);
  return decisions.filter(isRecord).map((decision) => ({ question: stringField(decision, 'what'), outcome: stringField(decision, 'outcome') }));
}

function commentsFromTaskJson(raw: unknown, refusedWrites: boolean): WorkbenchComment[] {
  const events = isRecord(raw) ? raw['events'] : undefined;
  if (!Array.isArray(events)) throw new WorkbenchError('workbench task detail missing events', STATUS_BAD_RESPONSE);
  const refused = (event: JsonRecord): boolean => event['kind'] !== 'comment' && stringField(event, 'body').startsWith(REFUSED_WRITE_PREFIX);
  const comments = events
    .filter((event): event is JsonRecord => isRecord(event) && COMMENT_EVENT_KINDS.has(event['kind']))
    .filter((event) => refusedWrites || !refused(event))
    .map((event) => ({
      actor: stringField(event, 'actor'), ...spokenWords(stringField(event, 'body')),
      actorAuthenticated: event['actor_authenticated'] === true, createdAt: epochSecondsField(event['created_at']),
      ...(refused(event) ? { takeBackOnly: true as const } : {}),
    }));
  return rejoinParts(comments);
}

const WORKBENCH_SIGNED_IN_ACTOR = 'human';
const TEXT_FIELDS = ['title', 'description', 'acceptance'] as const;
const INFORMING_FIELDS = [...TEXT_FIELDS, 'context', 'result'] as const;

function setsAny(body: string, fields: readonly string[]): boolean {
  const patch = parsedOrUndefined(body);
  return isRecord(patch) && fields.some((field) => stringField(patch, field) !== '');
}

function parsedOrUndefined(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isSignedEvent(task: JsonRecord, event: JsonRecord): boolean {
  if (event['actor_authenticated'] === true || event['actor'] === WORKBENCH_SIGNED_IN_ACTOR) return true;
  return event['kind'] === 'updated' && task['text_edited_by_authenticated'] === true
    && task['text_edited_by'] === event['actor'] && setsAny(stringField(event, 'body'), TEXT_FIELDS);
}

function informationFromTaskJson(raw: unknown): TicketInformation[] {
  if (!isRecord(raw) || !Array.isArray(raw['events'])) throw new WorkbenchError('workbench task detail missing events', STATUS_BAD_RESPONSE);
  return raw['events'].filter(isRecord)
    .filter((event) => (event['kind'] === 'comment' && !stringField(event, 'body').startsWith(REFUSED_WRITE_PREFIX))
      || (event['kind'] === 'updated' && setsAny(stringField(event, 'body'), INFORMING_FIELDS)))
    .map((event) => ({ actor: stringField(event, 'actor'), createdAt: epochSecondsField(event['created_at']) ?? 0, authenticated: isSignedEvent(raw, event) }));
}

function projectFromJson(raw: unknown): WorkbenchProject {
  if (!isRecord(raw)) throw new WorkbenchError('workbench returned a non-object project', STATUS_BAD_RESPONSE);
  const id = stringField(raw, 'id');
  if (id === '') throw new WorkbenchError('workbench project had no id', STATUS_BAD_RESPONSE);
  const status = raw['status'];
  const repoUrl = stringField(raw, 'repo_url').trim();
  return { id, name: stringField(raw, 'name'), status: status === 'paused' || status === 'archived' ? status : 'active', ...(repoUrl === '' ? {} : { repoUrl }) };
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

export const AUTH_INFO_PATH = '/api/auth/info';
const DOCUMENT_REVIEW_REASON = 'proposal_review';

async function retriedRequest(opts: WorkbenchClientOptions, send: () => Promise<unknown>, isRetryable: (error: unknown) => boolean): Promise<unknown> {
  for (const delay of opts.retryDelaysMs ?? WORKBENCH_RETRY_DELAYS_MS) {
    const outcome = await send().then((payload) => ({ payload }), (error: unknown) => ({ error }));
    if (!('error' in outcome)) return outcome.payload;
    if (!isRetryable(outcome.error)) throw outcome.error;
    await sleep(delay);
  }
  return send();
}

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

export function createWorkbenchAuthInfoReader(opts: WorkbenchClientOptions): () => Promise<unknown> {
  return () => workbenchRequest(opts, 'GET', AUTH_INFO_PATH);
}

export function createWorkbenchSpendReader(opts: WorkbenchClientOptions): () => Promise<unknown> {
  return () => workbenchRequest(opts, 'GET', '/api/okr/spend');
}

export interface DispatchRecord {
  runId: string;
  directiveId: number;
  model: string;
  trigger: 'auto' | 'tap';
  outcome: 'started' | 'failed';
  reason?: string;
}

export interface DeliveryRecord {
  commitSha: string;
  branch: string;
  healthStatus: 'healthy' | 'unhealthy' | 'unknown';
  releaseId?: string;
  liveUrl?: string;
  summary: string;
  evidence: string;
}

export interface WorkbenchAudit {
  recordDispatch(ticketId: string, record: DispatchRecord): Promise<void>;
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

export function createWorkbenchLiveRecorder(opts: WorkbenchClientOptions): LiveReleaseRecorder {
  return async ({ projectId, commitSha, releaseId, covers, confirmed: stillConfirmed, landed }) => {
    const confirmed = stillConfirmed?.();
    const reply = await workbenchRequest(opts, 'POST', '/api/live-releases', {
      project_id: projectId, commit_sha: commitSha, release_id: releaseId, covers, ...(confirmed === undefined || Object.keys(confirmed).length === 0 ? {} : { confirmed }),
      ...(landed === undefined ? {} : { landed }),
    });
    return isRecord(reply) ? stringList(reply['closed']) : [];
  };
}

export type WorkbenchDocumentState = WorkbenchDocumentRef & { status: string };

export function createWorkbenchDocumentReader(opts: WorkbenchClientOptions): (id: string) => Promise<WorkbenchDocumentState> {
  return async (id) => {
    const raw = await workbenchRequest(opts, 'GET', `/api/documents/${encodeURIComponent(id)}`);
    const status = isRecord(raw) ? stringField(raw, 'status') : '';
    if (status === '') throw new WorkbenchError('workbench document response had no status', STATUS_BAD_RESPONSE);
    return { ...documentRefFromJson(raw), status };
  };
}

export type WorkbenchDocumentUpdater = (
  id: string,
  input: { version: number } & Omit<CreateDocumentInput, 'projectId' | 'task'>,
) => Promise<WorkbenchDocumentRef>;

export function createWorkbenchDocumentUpdater(opts: WorkbenchClientOptions): WorkbenchDocumentUpdater {
  return async (id, { version, kind, title, content }) =>
    documentRefFromJson(await workbenchRequest(opts, 'PATCH', `/api/documents/${encodeURIComponent(id)}`, { version, kind, title, content }));
}

export type LiveReleaseRecorder = (record: { projectId: string; commitSha: string; releaseId: string; covers: readonly string[]; confirmed?: () => ConfirmedTickets; landed?: LandedTickets }) => Promise<readonly string[]>;

export function createWorkbenchOkrPoster(opts: WorkbenchClientOptions): (rows: readonly object[]) => Promise<void> {
  return async (rows) => {
    await workbenchRequest(opts, 'POST', '/api/okr/history', { rows });
  };
}

export interface FollowUp {
  key: string;
  projectId: string;
  title: string;
  due: string;
  source: string;
}

export interface WorkbenchFollowUps {
  openKeys(): Promise<string[]>;
  save(followUp: FollowUp): Promise<void>;
  complete(key: string): Promise<void>;
}

const FOLLOW_UP_PAGE_SIZE = 200;
const MAX_FOLLOW_UP_PAGES = 50;

function followUpKey(item: unknown): string {
  if (!isRecord(item) || typeof item['id'] !== 'string') throw new WorkbenchError('workbench follow-up has no key', STATUS_BAD_RESPONSE);
  return item['id'];
}

export function createWorkbenchFollowUps(opts: WorkbenchClientOptions): WorkbenchFollowUps {
  const post = async (body: JsonRecord): Promise<void> => {
    await workbenchRequest(opts, 'POST', '/api/follow-ups', body);
  };
  return {
    async openKeys() {
      const keys: string[] = [];
      for (let page = 0; page < MAX_FOLLOW_UP_PAGES; page += 1) {
        const query = new URLSearchParams({ kind: 'follow_up', limit: String(FOLLOW_UP_PAGE_SIZE), offset: String(page * FOLLOW_UP_PAGE_SIZE) });
        const items = itemsOf(await workbenchRequest(opts, 'GET', `/api/upcoming?${query.toString()}`), 'follow-up');
        keys.push(...items.map(followUpKey));
        if (items.length < FOLLOW_UP_PAGE_SIZE) return keys;
      }
      throw new WorkbenchError(`workbench follow-up list exceeded ${MAX_FOLLOW_UP_PAGES} pages`, STATUS_BAD_RESPONSE);
    },
    save: (followUp) => post({
      key: followUp.key, project_id: followUp.projectId, title: followUp.title, due: followUp.due, source: followUp.source, done: false,
    }),
    complete: (key) => post({ key, done: true }),
  };
}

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
  report(report: AgentRunReport): Promise<void>;
}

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

const USAGE_ROW_REFUSALS = new Set([400, 413, 422]);

const USAGE_ROW_MODEL_LIMIT = 20;

function modelUsageWire(modelUsage: Record<string, ModelTokens> | null): JsonRecord | null {
  const models = Object.entries(modelUsage ?? {});
  if (models.length === 0 || models.length > USAGE_ROW_MODEL_LIMIT) return null;
  return Object.fromEntries(models.map(([model, tokens]) => [model, tokensWire(tokens)]));
}

function tokensWire(tokens: ModelTokens | UsageRow): JsonRecord {
  return {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadTokens,
    cache_creation_input_tokens: tokens.cacheWriteTokens,
  };
}

export interface PreflightReason {
  code: 'permission' | 'infrastructure' | 'scope' | 'held' | 'missing_project' | 'unsupported' | 'other';
  owner: string;
  message: string;
}

export interface PreflightWireResult {
  task_id: string;
  task_version: number;
  outcome: 'executable' | 'refused' | 'unsupported';
  reasons: PreflightReason[];
}

export interface PreflightWireBatch {
  checked_at: number;
  ttl_seconds: number;
  next_check_seconds: number;
  results: PreflightWireResult[];
}

export interface PreflightPoster {
  record(batch: PreflightWireBatch): Promise<void>;
  invalidate(scope: { cause: 'permission'; all: true }): Promise<void>;
}

export function createWorkbenchPreflightPoster(opts: WorkbenchClientOptions): PreflightPoster {
  return {
    async record(batch) {
      await workbenchRequest(opts, 'POST', '/api/preflight', { ...batch });
    },
    async invalidate(scope) {
      await workbenchRequest(opts, 'POST', '/api/preflight/invalidate', { ...scope });
    },
  };
}

export function createWorkbenchUsageRowPoster(opts: WorkbenchClientOptions): UsageRowPoster {
  return {
    async post(row) {
      const body: JsonRecord = {
        idempotency_key: row.key,
        session_id: row.sessionId,
        task_id: row.ticketId,
        source: row.source,
        machine: AUDIT_MACHINE,
        chosen_model: row.chosenModel,
        model: row.model,
        ...tokensWire(row),
        run_id: row.runId,
        attempt: row.attempt,
        model_usage: modelUsageWire(row.modelUsage),
        estimated_cost_usd: row.estimatedCostUsd,
        quality_flags: row.flags.length === 0 ? null : row.flags,
        recorded_at: row.recordedAt,
      };
      try {
        await workbenchRequest(opts, 'POST', '/api/usage-rows', body);
      } catch (error) {
        if (!(error instanceof WorkbenchError)) throw error;
        if (error.status === HTTP_CONFLICT) return 'taken';
        if (USAGE_ROW_REFUSALS.has(error.status)) return 'refused';
        throw error;
      }
      return 'taken';
    },
  };
}

const EVENT_PAGE_SIZE = 500;
const MAX_EVENT_PAGES = 400;

export interface WorkbenchHistoryReader {
  listDoneTasks(): Promise<unknown[]>;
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

export interface WorkbenchEvent {
  kind: string;
  taskId: string | undefined;
}

export interface WorkbenchEventPage {
  events: WorkbenchEvent[];
  nextCursor: number;
  more: boolean;
}

function eventFromJson(raw: unknown): WorkbenchEvent {
  if (!isRecord(raw) || typeof raw['kind'] !== 'string') throw new WorkbenchError('workbench event had no kind', STATUS_BAD_RESPONSE);
  return { kind: raw['kind'], taskId: typeof raw['task_id'] === 'string' ? raw['task_id'] : undefined };
}

export function createWorkbenchEventReader(opts: WorkbenchClientOptions): (after: number) => Promise<WorkbenchEventPage> {
  return async (after) => {
    const payload = await workbenchRequest(opts, 'GET', `/api/events?after=${after}&limit=${EVENT_PAGE_SIZE}&compact=true`);
    const events = itemsOf(payload, 'event').map(eventFromJson);
    const more = isRecord(payload) ? payload['more'] : undefined;
    const nextCursor = isRecord(payload) ? payload['next_cursor'] : undefined;
    if (typeof more !== 'boolean' || typeof nextCursor !== 'number') {
      throw new WorkbenchError('workbench event page did not say where it ends', STATUS_BAD_RESPONSE);
    }
    return { events, nextCursor, more };
  };
}

export type LabelledTicket = WorkbenchTicket & { completedAt: number | undefined };

export function createWorkbenchLabelReader(opts: WorkbenchClientOptions): (label: string) => Promise<LabelledTicket[]> {
  return async (label) => {
    const tickets: LabelledTicket[] = [];
    for (let page = 0; page < MAX_TASK_PAGES; page += 1) {
      const query = new URLSearchParams({ label, status: 'all', limit: String(TASK_PAGE_SIZE), offset: String(page * TASK_PAGE_SIZE) });
      const send = (): Promise<unknown> => workbenchRequest(opts, 'GET', `/api/tasks?${query.toString()}`);
      const items = itemsOf(await retriedRequest(opts, send, isWorkbenchUnreachable), 'task');
      tickets.push(...items.map(labelledTicketFromJson));
      if (items.length < TASK_PAGE_SIZE) return tickets;
    }
    throw new WorkbenchError(`workbench task list for label ${label} exceeded ${MAX_TASK_PAGES} pages`, STATUS_BAD_RESPONSE);
  };
}

function labelledTicketFromJson(raw: unknown): LabelledTicket {
  const ticket = ticketFromJson(raw);
  const completed = isRecord(raw) ? epochSecondsField(raw['completed_at']) : undefined;
  return { ...ticket, completedAt: completed === undefined ? undefined : completed * MS_PER_SECOND };
}

export function createWorkbenchClient(opts: WorkbenchClientOptions): WorkbenchClient {
  const request = (method: string, path: string, body?: JsonRecord, claimToken?: string): Promise<unknown> =>
    workbenchRequest(opts, method, path, body, claimToken);
  const retried = (method: string, path: string, body?: JsonRecord, isRetryable = isWorkbenchUnreachable): Promise<unknown> =>
    retriedRequest(opts, () => request(method, path, body), isRetryable);
  const conformed = (blocker: unknown): unknown => conformingBlocker(blocker, { now: new Date(), waitUrl: opts.waitUrl });
  const claimRetried = async (id: string, leaseSeconds: number, reason: string | undefined): Promise<unknown> => {
    const body = reason === undefined ? { lease_seconds: leaseSeconds } : { lease_seconds: leaseSeconds, reason };
    const post = (): Promise<unknown> => request('POST', `${taskPath(id)}/claim`, body);
    let answerLost: Error | undefined;
    const refusedAfterLoss = (error: unknown): unknown => {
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

  const listTaskPages = async (projectId: string | undefined, status: string): Promise<unknown[]> => {
    const tasks: unknown[] = [];
    for (let page = 0; page < MAX_TASK_PAGES; page += 1) {
      const query = new URLSearchParams({
        ...(projectId === undefined ? {} : { project_id: projectId }), status, limit: String(TASK_PAGE_SIZE), offset: String(page * TASK_PAGE_SIZE),
      });
      const items = itemsOf(await retried('GET', `/api/tasks?${query.toString()}`), 'task');
      tasks.push(...items);
      if (items.length < TASK_PAGE_SIZE) return tasks;
    }
    throw new WorkbenchError(`workbench task list for ${projectId ?? 'all projects'} exceeded ${MAX_TASK_PAGES} pages`, STATUS_BAD_RESPONSE);
  };

  const taskPath = (id: string): string => `/api/tasks/${encodeURIComponent(id)}`;
  const documentPath = (id: string): string => `/api/documents/${encodeURIComponent(id)}`;

  const kevinHold = kevinHoldClient(opts);
  return {
    ...(kevinHold === undefined ? {} : { kevinHold }),
    async listReady(projectId) {
      return (await listTaskPages(projectId, 'ready')).map(ticketFromJson);
    },
    async listProjects() {
      return itemsOf(await retried('GET', '/api/projects'), 'project').map(projectFromJson);
    },
    async listTasks(projectId, status) {
      return (await listTaskPages(projectId, status)).map(taskDetailFromJson);
    },
    async listBlocked() {
      return (await listTaskPages(undefined, 'blocked')).map(ticketFromJson);
    },
    async getTicketState(id) {
      return ticketStateFromJson(await retried('GET', taskPath(id)));
    },
    async listComments(id, limit, options) {
      const comments = commentsFromTaskJson(await retried('GET', `${taskPath(id)}?events=full`), options?.refusedWrites === true);
      return limit <= 0 ? [] : comments.slice(-limit);
    },
    async listInformation(id) {
      return informationFromTaskJson(await retried('GET', `${taskPath(id)}?events=full`));
    },
    async listDecisions(id) {
      return decisionsFromTaskJson(await retried('GET', taskPath(id)));
    },
    async getTicket(id) {
      return singleTicketFromJson(await retried('GET', taskPath(id)));
    },
    async createTicket(input) {
      const keyed = input.idempotencyKey !== undefined && input.idempotencyKey !== '';
      return ticketFromJson(await retried('POST', '/api/tasks', createTicketBody(input), keyed ? isCreateRetryable : () => false));
    },
    async updateTicket(id, version, patch, claimToken) {
      const body = 'blocker' in patch ? { ...patch, blocker: conformed(patch['blocker']) } : patch;
      return ticketFromJson(await request('PATCH', taskPath(id), { ...body, version }, claimToken));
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
      const body = blocker === undefined ? { reason } : { reason, to_status: 'blocked', blocker: conformed(blocker) };
      await request('POST', `${taskPath(id)}/release`, body, claimToken);
    },
    async comment(id, text, shape) {
      for (const [index, part] of commentParts(text).entries()) {
        const path = `${taskPath(id)}/comments`;
        const payload = commentPayload(part, shape);
        await (index === 0 ? request('POST', path, payload) : retried('POST', path, payload, isCreateRetryable));
      }
    },
    async createDocument(input) {
      const task = input.task === undefined ? {} : { task_id: input.task.id };
      const body = { project_id: input.projectId, ...task, kind: input.kind, title: input.title, content: input.content };
      return documentRefFromJson(await request('POST', '/api/documents', body, input.task?.claimToken));
    },
    async submitDocument(id, version, revision, options) {
      const route = options?.routine === true ? { routine: true } : { review_reason: DOCUMENT_REVIEW_REASON };
      return documentRefFromJson(await request('POST', `${documentPath(id)}/reviews`, { action: 'submit', version, revision, ...route }, options?.claimToken));
    },
  };
}

export interface OpenBoardroomAsk {
  id: string;
  version: number;
  what: string;
  why: string;
  defaultAction: string;
  deadline: number;
  ticket?: string;
  question?: BoardroomQuestion;
}

export interface BoardroomQuestion {
  recommendation: string;
  options: string[];
  effects?: string[];
}

export type BoardroomApproval = 'approved' | 'refused';

export interface WorkbenchAskClient {
  listOpenAsks(): Promise<OpenBoardroomAsk[]>;
  approveAsk(askId: string, version: number, telegramUserId: string): Promise<BoardroomApproval>;
  answerQuestion(askId: string, version: number, outcome: string, telegramUserId: string): Promise<BoardroomApproval>;
  reportQuestionShown(askId: string, telegramUserId: string): Promise<void>;
  recordDecision(taskId: string, what: string, outcome: string, telegramUserId: string, closes: boolean): Promise<void>;
}

function askOfRecord(record: unknown): OpenBoardroomAsk | undefined {
  if (!isRecord(record) || typeof record['id'] !== 'string' || !isRecord(record['body'])) return undefined;
  const body = record['body'];
  if (typeof body['version'] !== 'number') return undefined;
  const shared = {
    id: record['id'],
    version: body['version'],
    what: String(body['what'] ?? ''),
    why: String(body['why'] ?? ''),
    defaultAction: String(body['default_action'] ?? ''),
    ...(typeof body['task_id'] === 'string' ? { ticket: body['task_id'] } : {}),
  };
  if (body['question'] === true) return questionAsk(shared, body);
  return typeof body['deadline'] === 'number' ? { ...shared, deadline: body['deadline'] } : undefined;
}

function questionAsk(shared: Omit<OpenBoardroomAsk, 'deadline'>, body: Record<string, unknown>): OpenBoardroomAsk | undefined {
  const listed = Array.isArray(body['options']) ? body['options'] : [];
  const options = listed.map((option) => (isRecord(option) && typeof option['label'] === 'string' ? option['label'] : ''));
  if (options.length === 0 || options.includes('')) return undefined;
  const effects = listed.map((option) => (isRecord(option) ? String(option['effect'] ?? '') : ''));
  const marked = effects.some((effect) => effect !== '') ? { effects } : {};
  return { ...shared, deadline: 0, question: { recommendation: String(body['recommendation'] ?? ''), options, ...marked } };
}

const MAX_DECISION_WHAT = 500;
const MAX_DECISION_OUTCOME = 200;

function markedClip(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

async function resolveAsk(opts: WorkbenchClientOptions, askId: string, resolution: Record<string, unknown>): Promise<BoardroomApproval> {
  try {
    await workbenchRequest(opts, 'POST', `/api/boardroom/asks/${encodeURIComponent(askId)}/resolve`, resolution);
    return 'approved';
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === HTTP_CONFLICT) return 'refused';
    throw error;
  }
}

export function createWorkbenchAskClient(opts: WorkbenchClientOptions): WorkbenchAskClient {
  return {
    async listOpenAsks() {
      const payload = await workbenchRequest(opts, 'GET', '/api/boardroom/asks');
      const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
      return items.map(askOfRecord).filter((ask): ask is OpenBoardroomAsk => ask !== undefined);
    },
    approveAsk: (askId, version, telegramUserId) => resolveAsk(opts, askId, { version, outcome: 'approved', telegram_user_id: telegramUserId }),
    answerQuestion: (askId, version, outcome, telegramUserId) => resolveAsk(opts, askId, { version, outcome, telegram_user_id: telegramUserId }),
    async recordDecision(taskId, what, outcome, telegramUserId, closes) {
      const decision = { task_id: taskId, what: markedClip(what, MAX_DECISION_WHAT), outcome: markedClip(outcome, MAX_DECISION_OUTCOME), telegram_user_id: telegramUserId, closes };
      await retriedRequest(opts, () => workbenchRequest(opts, 'POST', '/api/boardroom/decisions', decision), isWorkbenchUnreachable);
    },
    async reportQuestionShown(askId, telegramUserId) {
      await workbenchRequest(opts, 'POST', `/api/boardroom/questions/${encodeURIComponent(askId)}/shown`, { telegram_user_id: telegramUserId });
    },
  };
}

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

export interface UncheckedQuestion {
  id: string;
  ticketId: string;
  kind: string;
  what: string;
  why: string;
  recommendation: string;
  options: string[];
}

export type QuestionDecision = 'confirm' | 'decline';

export interface WorkbenchQuestionCheckClient {
  listUnchecked(): Promise<UncheckedQuestion[]>;
  decide(id: string, decision: QuestionDecision, reason: string): Promise<void>;
}

function uncheckedOfRecord(record: unknown): UncheckedQuestion | undefined {
  if (!isRecord(record) || typeof record['id'] !== 'string' || typeof record['task_id'] !== 'string') return undefined;
  const listed = Array.isArray(record['options']) ? record['options'] : [];
  return {
    id: record['id'],
    ticketId: record['task_id'],
    kind: String(record['kind'] ?? ''),
    what: String(record['what'] ?? ''),
    why: String(record['why'] ?? ''),
    recommendation: String(record['recommendation'] ?? ''),
    options: listed.map((option) => (isRecord(option) ? `${effectPrefix(option['effect'])}${String(option['label'])}` : String(option))),
  };
}

export function createWorkbenchQuestionCheckClient(opts: WorkbenchClientOptions): WorkbenchQuestionCheckClient {
  return {
    async listUnchecked() {
      const payload = await workbenchRequest(opts, 'GET', '/api/boardroom/questions/pending');
      const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
      return items.map(uncheckedOfRecord).filter((question): question is UncheckedQuestion => question !== undefined);
    },
    async decide(id, decision, reason) {
      await workbenchRequest(opts, 'POST', `/api/boardroom/questions/${encodeURIComponent(id)}/confirm`, { version: 1, decision, reason });
    },
  };
}
