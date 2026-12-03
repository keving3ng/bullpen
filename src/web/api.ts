import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { RunSummary } from '../coordinator/supervisor.js';
import { listDirectives } from '../directives.js';
import { isJobApproved } from '../job-approval.js';
import { listEvents, listLatestEvents, listLatestMessages } from '../store/events.js';
import { listActiveHolds } from '../store/holds.js';
import { listJobs } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import type { UsageStatus } from '../usage/pacer.js';
import { sendClientJson } from './client-json.js';
import { queueView, servicesView } from './heartbeat-view.js';
import { logWebError } from './log-error.js';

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
const HTTP_NOT_FOUND = 404;
const HTTP_INTERNAL_ERROR = 500;
const ERROR_STAGE = 'web_api';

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

type ApiRoute = (query: URLSearchParams, deps: ApiDeps) => ApiResult;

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

/** Without `after`: the newest `limit` events (replay on load). With `after=<id>`: the next `limit` events after it. */
function eventsRoute(query: URLSearchParams, deps: ApiDeps): ApiResult {
  const after = parseNonNegativeInteger(query.get(AFTER_PARAM));
  if (!after.ok) return badRequest(AFTER_PARAM);
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, MAX_EVENTS_LIMIT);
  const events = after.value === undefined ? listLatestEvents(deps.db, limit) : listEvents(deps.db, after.value, limit);
  const lastId = events.at(-1)?.id ?? after.value ?? null;
  return ok({ events, lastId });
}

function chatRoute(query: URLSearchParams, deps: ApiDeps): ApiResult {
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, DEFAULT_CHAT_LIMIT);
  return ok({ events: listLatestMessages(deps.db, CHAT_ACTORS, limit) });
}

function runsRoute(_query: URLSearchParams, deps: ApiDeps): ApiResult {
  return ok({ active: deps.activeRuns(), ended: listRecentRuns(deps.db, { limit: ENDED_RUNS_LIMIT }) });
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
  ['/api/runs', runsRoute],
  ['/api/queue', (_query, deps) => ok(queueView(deps.db))],
  ['/api/directives', (_query, deps) => ok(listDirectives(deps.db, false))],
  ['/api/jobs', jobsRoute],
  ['/api/usage', (_query, deps) => ok(deps.usage())],
  ['/api/services', (_query, deps) => ok(servicesView(deps.db, deps.serviceKeys))],
  ['/api/holds', (_query, deps) => ok(listActiveHolds(deps.db, deps.now()))],
  ['/api/chat', chatRoute],
]);

function runRoute(route: ApiRoute, path: string, query: URLSearchParams, deps: ApiDeps): ApiResult {
  try {
    return route(query, deps);
  } catch (error) {
    logWebError(deps.db, deps.redactor, `${ERROR_STAGE} ${path}`, error);
    return { status: HTTP_INTERNAL_ERROR, body: { error: 'internal' } };
  }
}

/**
 * Answers a GET under /api/ for a caller that has already checked the session. Unknown /api/ paths get a
 * JSON 404. Every body goes through the redactor.
 */
export function serveApi(res: ServerResponse, path: string, query: URLSearchParams, deps: ApiDeps): void {
  const route = ROUTES.get(path);
  if (route === undefined) return sendClientJson(res, deps.redactor, HTTP_NOT_FOUND, { error: 'not_found' });
  const result = runRoute(route, path, query, deps);
  sendClientJson(res, deps.redactor, result.status, result.body);
}
