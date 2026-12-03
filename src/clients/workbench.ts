export interface WorkbenchTicket {
  id: string;
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  status: string;
  version: number;
  labels: string[];
  /** Workbench P0–P3 (0 is most urgent); missing or malformed reads as DEFAULT_PRIORITY. */
  priority: number;
  /** Workbench `created_by` (the agent or human that created the ticket); '' when missing. */
  createdBy: string;
}

export interface CreateTicketInput {
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  labels: string[];
  status: 'backlog' | 'ready';
  idempotencyKey: string;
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
}

export interface WorkbenchClient {
  listReady(projectId: string): Promise<WorkbenchTicket[]>;
  getTicket(id: string): Promise<WorkbenchTicket>;
  createTicket(input: CreateTicketInput): Promise<WorkbenchTicket>;
  updateTicket(id: string, version: number, patch: Record<string, unknown>, claimToken?: string): Promise<WorkbenchTicket>;
  claim(id: string, leaseSeconds: number): Promise<{ claimToken: string; ticket: WorkbenchTicket }>;
  heartbeat(id: string, claimToken: string): Promise<void>;
  release(id: string, claimToken: string, reason: string): Promise<void>;
  comment(id: string, body: string): Promise<void>;
  /** POST /api/documents. */
  createDocument(input: CreateDocumentInput): Promise<WorkbenchDocumentRef>;
  /** Submits a document version for Kevin's review (POST /api/documents/{id}/reviews, action submit). */
  submitDocument(id: string, version: number, revision: number): Promise<void>;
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

const REQUEST_TIMEOUT_MS = 15_000;
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 3;
const DEFAULT_PRIORITY = 2;
const STATUS_UNREACHABLE = 0;
const STATUS_BAD_RESPONSE = 502;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
    labels: Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [],
    priority: priorityField(raw['priority']),
    createdBy: stringField(raw, 'created_by'),
  };
}

function createTicketBody(input: CreateTicketInput): JsonRecord {
  return {
    project_id: input.projectId,
    title: input.title,
    description: input.description,
    acceptance: input.acceptance,
    labels: input.labels,
    status: input.status,
    idempotency_key: input.idempotencyKey,
  };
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

export function createWorkbenchClient(opts: WorkbenchClientOptions): WorkbenchClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  async function request(method: string, path: string, body?: JsonRecord, claimToken?: string): Promise<unknown> {
    const headers: Record<string, string> = { 'X-Agent': opts.agent, 'Content-Type': 'application/json' };
    if (claimToken !== undefined) headers['X-Claim-Token'] = claimToken;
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

  const taskPath = (id: string): string => `/api/tasks/${encodeURIComponent(id)}`;
  const documentPath = (id: string): string => `/api/documents/${encodeURIComponent(id)}`;

  return {
    async listReady(projectId) {
      const query = new URLSearchParams({ project_id: projectId, status: 'ready' });
      const payload = await request('GET', `/api/tasks?${query.toString()}`);
      const items = isRecord(payload) ? payload['items'] : undefined;
      if (!Array.isArray(items)) {
        throw new WorkbenchError('workbench task list missing items', STATUS_BAD_RESPONSE);
      }
      return items.map(ticketFromJson);
    },
    async getTicket(id) {
      return ticketFromJson(await request('GET', taskPath(id)));
    },
    async createTicket(input) {
      return ticketFromJson(await request('POST', '/api/tasks', createTicketBody(input)));
    },
    async updateTicket(id, version, patch, claimToken) {
      return ticketFromJson(await request('PATCH', taskPath(id), { ...patch, version }, claimToken));
    },
    async claim(id, leaseSeconds) {
      const payload = await request('POST', `${taskPath(id)}/claim`, { lease_seconds: leaseSeconds });
      const claimToken = isRecord(payload) ? payload['claim_token'] : undefined;
      if (typeof claimToken !== 'string' || claimToken === '') {
        throw new WorkbenchError('workbench claim response had no claim_token', STATUS_BAD_RESPONSE);
      }
      return { claimToken, ticket: ticketFromJson(payload) };
    },
    async heartbeat(id, claimToken) {
      await request('POST', `${taskPath(id)}/heartbeat`, {}, claimToken);
    },
    async release(id, claimToken, reason) {
      await request('POST', `${taskPath(id)}/release`, { reason }, claimToken);
    },
    async comment(id, body) {
      await request('POST', `${taskPath(id)}/comments`, { body });
    },
    async createDocument(input) {
      const body = { project_id: input.projectId, kind: input.kind, title: input.title, content: input.content };
      return documentRefFromJson(await request('POST', '/api/documents', body));
    },
    async submitDocument(id, version, revision) {
      await request('POST', `${documentPath(id)}/reviews`, { action: 'submit', version, revision });
    },
  };
}
