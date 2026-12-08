import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { RunSummary } from '../coordinator/supervisor.js';
import { listDirectives } from '../directives.js';
import type { Directive } from '../directives.js';
import { isJobApproved } from '../job-approval.js';
import { readEventsAfter, readLatestEvents, readLatestMessages } from '../store/events.js';
import { listActiveHolds } from '../store/holds.js';
import { listJobs } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import type { StoredEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import type { UsageStatus } from '../usage/pacer.js';
import { sendClientJson } from './client-json.js';
import { queueView, servicesView } from './heartbeat-view.js';
import { logWebError } from './log-error.js';
import { isChatEvent } from './chat-privacy.js';
import { capBySize } from './size-cap.js';

export const API_PREFIX = '/api/';
/** Replay and paging cap for /api/events (and /api/chat). */
export const MAX_EVENTS_LIMIT = 500;
const DEFAULT_CHAT_LIMIT = 100;
const MIN_LIMIT = 1;
const ENDED_RUNS_LIMIT = 50;
const CHAT_ACTORS = ['kevin', 'leon'] as const;
const AFTER_PARAM = 'after';
const LIMIT_PARAM = 'limit';
const NON_NEGATIVE_INTEGER = /^\d{1,15}$/;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_INTERNAL_ERROR = 500;
const ERROR_STAGE = 'web_api';
/** /api/runs is cached this long: it is the heaviest read and the UI may poll it. */
export const RUNS_CACHE_MS = 5_000;

/** What the read API reads. Every source is data Bullpen already holds: no network call is made for a request. */
export interface ApiDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now(): Date;
  activeRuns(): RunSummary[];
  usage(): UsageStatus;
  /** Health keys of the configured services (`healthServiceKey` per project), in config order. */
  serviceKeys: string[];
}

interface ApiResult {
  status: number;
  body: unknown;
}

/** What a request may see: `chat` only with a session from Kevin's /web link (chat-privacy.ts). */
interface Viewer {
  chat: boolean;
}

type ApiRoute = (query: URLSearchParams, deps: ApiDeps, viewer: Viewer) => ApiResult;

/** Chat events are dropped for a viewer without a session; ids and paging are unchanged (`lastId` still moves past them). */
function visible(events: StoredEvent[], viewer: Viewer): StoredEvent[] {
  return viewer.chat ? events : events.filter((event) => !isChatEvent(event));
}

/** A parsed optional query parameter: absent (`value` undefined), a non-negative integer, or invalid. */
type ParsedParam = { ok: true; value: number | undefined } | { ok: false };

function ok(body: unknown): ApiResult {
  return { status: HTTP_OK, body };
}

function badRequest(param: string): ApiResult {
  return { status: HTTP_BAD_REQUEST, body: { error: 'bad_request', param } };
}

function parseNonNegativeInteger(raw: string | null): ParsedParam {
  if (raw === null) return { ok: true, value: undefined };
  if (!NON_NEGATIVE_INTEGER.test(raw)) return { ok: false };
  return { ok: true, value: Number(raw) };
}

/** Clamps a requested limit to [1, 500]; absent means `fallback`. */
function clampLimit(requested: number | undefined, fallback: number): number {
  const limit = requested ?? fallback;
  return Math.min(MAX_EVENTS_LIMIT, Math.max(MIN_LIMIT, limit));
}

/** The newest `limit` events (replay on load), cut to 1 MB from the old end; `lastId` is the newest id read. */
function latestEvents(deps: ApiDeps, limit: number, viewer: Viewer): ApiResult {
  const page = readLatestEvents(deps.db, limit);
  const capped = capBySize(visible(page.events, viewer), 'last');
  return ok({ events: capped.items, lastId: page.lastScannedId ?? null, truncated: capped.truncated });
}

/**
 * The next `limit` events after `after`, cut to 1 MB from the new end. `lastId` is where to continue: past any
 * skipped corrupt row, or the last row sent when the page was cut.
 */
function eventsAfter(deps: ApiDeps, after: number, limit: number, viewer: Viewer): ApiResult {
  const page = readEventsAfter(deps.db, after, limit);
  const capped = capBySize(visible(page.events, viewer), 'first');
  const lastSent = capped.items.at(-1)?.id;
  const lastId = capped.truncated ? (lastSent ?? after) : (page.lastScannedId ?? after);
  return ok({ events: capped.items, lastId, truncated: capped.truncated });
}

/** Without `after`: the newest events. With `after=<id>`: the next events after it. Corrupt rows are skipped. */
function eventsRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  const after = parseNonNegativeInteger(query.get(AFTER_PARAM));
  if (!after.ok) return badRequest(AFTER_PARAM);
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, MAX_EVENTS_LIMIT);
  if (after.value === undefined) return latestEvents(deps, limit, viewer);
  return eventsAfter(deps, after.value, limit, viewer);
}

/** Kevin's chat with Leon: only with a session (BULLPEN-89, directive #23), else a JSON 401 the page shows as "sign in". */
function chatRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, DEFAULT_CHAT_LIMIT);
  const capped = capBySize(readLatestMessages(deps.db, CHAT_ACTORS, limit).events, 'last');
  return ok({ events: capped.items, truncated: capped.truncated });
}

function runsBody(deps: ApiDeps): unknown {
  return { active: deps.activeRuns(), ended: listRecentRuns(deps.db, { limit: ENDED_RUNS_LIMIT }) };
}

/** A proposed (inactive) standing rule is Leon's text, not Kevin's: shown, so Kevin can approve it, but marked. */
function directiveView(directive: Directive): Record<string, unknown> {
  return { ...directive, untrusted: directive.kind === 'standing' && !directive.active };
}

/** As list_jobs fences it for Leon, the prompt of an unapproved or revoked prompt job is not shown at all here. */
function jobView(db: DatabaseSync, job: Job): Record<string, unknown> {
  const approved = isJobApproved(db, job);
  const view: Record<string, unknown> = {
    id: job.id,
    name: job.name,
    kind: job.kind,
    schedule: job.schedule,
    delivery: job.delivery,
    active: job.active,
    directiveId: job.directiveId ?? null,
    lastFireAt: job.lastFireAt ?? null,
    lastStatus: job.lastStatus ?? null,
    approved,
  };
  if (approved) view['prompt'] = job.prompt;
  return view;
}

function jobsRoute(_query: URLSearchParams, deps: ApiDeps): ApiResult {
  return ok(listJobs(deps.db, false).map((job) => jobView(deps.db, job)));
}

const ROUTES = new Map<string, ApiRoute>([
  ['/api/events', eventsRoute],
  ['/api/queue', (_query, deps) => ok(queueView(deps.db))],
  ['/api/directives', (_query, deps) => ok(listDirectives(deps.db, false).map(directiveView))],
  ['/api/jobs', jobsRoute],
  ['/api/usage', (_query, deps) => ok(deps.usage())],
  ['/api/services', (_query, deps) => ok(servicesView(deps.db, deps.serviceKeys))],
  ['/api/holds', (_query, deps) => ok(listActiveHolds(deps.db, deps.now()))],
  ['/api/chat', chatRoute],
]);

function runRoute(route: ApiRoute, path: string, query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  try {
    return route(query, deps, viewer);
  } catch (error) {
    logWebError(deps.db, deps.redactor, `${ERROR_STAGE} ${path}`, error);
    return { status: HTTP_INTERNAL_ERROR, body: { error: 'internal' } };
  }
}

const RUNS_PATH = '/api/runs';

interface CachedBody {
  atMs: number;
  body: unknown;
}

/** The read API. Holds the one piece of state the routes need: the 5 s /api/runs cache. */
export class ApiRouter {
  private runsCache: CachedBody | undefined;

  constructor(private readonly deps: ApiDeps) {}

  /**
   * Answers a GET under /api/ for a caller that has already checked the Host and the client. `chat` is true
   * only with a valid session: without one the chat is left out (chat-privacy.ts). Unknown /api/ paths get a
   * JSON 404. Every body goes through the redactor.
   */
  serve(res: ServerResponse, path: string, query: URLSearchParams, chat: boolean): void {
    const route = path === RUNS_PATH ? () => this.cachedRuns() : ROUTES.get(path);
    if (route === undefined) return sendClientJson(res, this.deps.redactor, HTTP_NOT_FOUND, { error: 'not_found' });
    const result = runRoute(route, path, query, this.deps, { chat });
    sendClientJson(res, this.deps.redactor, result.status, result.body);
  }

  private cachedRuns(): ApiResult {
    const nowMs = this.deps.now().getTime();
    const cached = this.runsCache;
    if (cached !== undefined && nowMs - cached.atMs < RUNS_CACHE_MS) return ok(cached.body);
    const body = runsBody(this.deps);
    this.runsCache = { atMs: nowMs, body };
    return ok(body);
  }
}
