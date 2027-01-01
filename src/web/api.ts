import type { ServerResponse } from 'node:http';
import { chatgptMeter } from '../usage/chatgpt-meter.js';
import { leonUsageByCause } from '../usage/model-calls.js';
import { usageBySource, usageByTicket } from '../usage/usage-rows.js';
import { auditFindingsView } from '../audit/findings-lifecycle.js';
import { modelStats } from '../reports/model-stats.js';
import { allowStatsReader, MODEL_STATS_PATH } from './stats-reader.js';
import type { RerouteMode } from '../reroute/policy.js';
import { rerouteGate, rerouteReport } from '../reroute/report.js';
import { recommendationsSince, transfersSince } from '../reroute/store.js';
import { CAPABILITY_EXCLUDES, capabilityOf, listCapabilities, weeklyCapabilityReport } from '../triage/capability-ledger.js';
import type { DatabaseSync } from 'node:sqlite';
import type { RunSummary } from '../coordinator/supervisor.js';
import { listDirectives } from '../directives.js';
import type { HistoryFeed } from '../history/feed.js';
import type { Directive } from '../directives.js';
import { isJobApproved } from '../job-approval.js';
import { readEventsAfter, readLatestEvents, readLatestMessages } from '../store/events.js';
import { readReviewerBlocks } from '../release/block-event.js';
import { listActiveHolds } from '../store/holds.js';
import { listJobs } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import type { StoredEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import { loopTrace, releaseTraces } from '../trace/release-trace.js';
import type { TierSpend } from '../usage/failover.js';
import type { UsageStatus } from '../usage/pacer.js';
import { sendClientJson } from './client-json.js';
import { queueView, servicesView } from './heartbeat-view.js';
import { logWebError } from './log-error.js';
import { PROTOTYPE_PROJECT_PREFIX, publicEvent } from './chat-privacy.js';
import { overviewView } from './overview.js';
import { capBySize } from './size-cap.js';

export const API_PREFIX = '/api/';
export const MAX_EVENTS_LIMIT = 500;
const DEFAULT_CHAT_LIMIT = 100;
const DEFAULT_RELEASE_BLOCKS_LIMIT = 20;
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
const HTTP_UNAVAILABLE = 503;
const ERROR_STAGE = 'web_api';
export const RUNS_CACHE_MS = 5_000;
const CLAUDE_USAGE_DAYS = 7;

export interface ApiDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now(): Date;
  activeRuns(): RunSummary[];
  usage(): UsageStatus;
  apiCredit(): TierSpend;
  liveSettings(): string;
  serviceKeys: string[];
  tz: string;
  ticketStatus?(ticket: string, recent: boolean): string | undefined;
  history(): HistoryFeed | undefined;
  capabilityFingerprint?(): string;
  rerouteMode?: RerouteMode;
  statsReaderOrigin?: string | undefined;
}

interface ApiResult {
  status: number;
  body: unknown;
}

interface Viewer {
  chat: boolean;
}

type ApiRoute = (query: URLSearchParams, deps: ApiDeps, viewer: Viewer) => ApiResult;

function visible(events: StoredEvent[], viewer: Viewer): StoredEvent[] {
  return viewer.chat ? events : events.flatMap((event) => publicEvent(event) ?? []);
}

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

function clampLimit(requested: number | undefined, fallback: number): number {
  const limit = requested ?? fallback;
  return Math.min(MAX_EVENTS_LIMIT, Math.max(MIN_LIMIT, limit));
}

function latestEvents(deps: ApiDeps, limit: number, viewer: Viewer): ApiResult {
  const page = readLatestEvents(deps.db, limit);
  const capped = capBySize(visible(page.events, viewer), 'last');
  return ok({ events: capped.items, lastId: page.lastScannedId ?? null, truncated: capped.truncated });
}

function eventsAfter(deps: ApiDeps, after: number, limit: number, viewer: Viewer): ApiResult {
  const page = readEventsAfter(deps.db, after, limit);
  const capped = capBySize(visible(page.events, viewer), 'first');
  const lastSent = capped.items.at(-1)?.id;
  const lastId = capped.truncated ? (lastSent ?? after) : (page.lastScannedId ?? after);
  return ok({ events: capped.items, lastId, truncated: capped.truncated });
}

function eventsRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  const after = parseNonNegativeInteger(query.get(AFTER_PARAM));
  if (!after.ok) return badRequest(AFTER_PARAM);
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, MAX_EVENTS_LIMIT);
  if (after.value === undefined) return latestEvents(deps, limit, viewer);
  return eventsAfter(deps, after.value, limit, viewer);
}

function releaseBlocksRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, DEFAULT_RELEASE_BLOCKS_LIMIT);
  return ok({ blocks: readReviewerBlocks(deps.db, limit) });
}

function chatRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, DEFAULT_CHAT_LIMIT);
  const capped = capBySize(readLatestMessages(deps.db, CHAT_ACTORS, limit).events, 'last');
  return ok({ events: capped.items, truncated: capped.truncated });
}

interface RunsBody {
  active: RunSummary[];
  ended: ReturnType<typeof listRecentRuns>;
}

function runsBody(deps: ApiDeps): RunsBody {
  return { active: deps.activeRuns(), ended: listRecentRuns(deps.db, { limit: ENDED_RUNS_LIMIT }) };
}

function runsView(body: RunsBody, viewer: Viewer): RunsBody {
  if (viewer.chat) return body;
  const ended = body.ended.map((run) => {
    if (!run.project.startsWith(PROTOTYPE_PROJECT_PREFIX)) return run;
    const { reason: _reason, ...shown } = run;
    return shown;
  });
  return { ...body, ended };
}

function queueRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  const view = queueView(deps.db);
  if (viewer.chat) return ok(view);
  const ready = view.ready.map((item) => (item.project.startsWith(PROTOTYPE_PROJECT_PREFIX) ? { ...item, title: '', reason: undefined, notStarted: undefined } : item));
  return ok({ ...view, ready });
}

function directivesRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  return ok(listDirectives(deps.db, false).map((directive) => {
    const view = directiveView(directive);
    if (!viewer.chat && directive.id !== 0) delete view['text'];
    return view;
  }));
}

function holdsRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  const holds = listActiveHolds(deps.db, deps.now());
  return ok(viewer.chat ? holds : holds.map(({ reason: _reason, ...hold }) => hold));
}

function directiveView(directive: Directive): Record<string, unknown> {
  return { ...directive, untrusted: directive.kind === 'standing' && !directive.active };
}

function jobView(db: DatabaseSync, job: Job, viewer: Viewer): Record<string, unknown> {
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
  if (approved && viewer.chat) view['prompt'] = job.prompt;
  return view;
}

function jobsRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  return ok(listJobs(deps.db, false).map((job) => jobView(deps.db, job, viewer)));
}

function historyRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const feed = deps.history();
  return feed === undefined ? { status: HTTP_UNAVAILABLE, body: { error: 'not_ready' } } : ok(feed);
}

function tracesRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  return ok({ releases: releaseTraces(deps.db), loop: loopTrace(deps.db, deps.now()) ?? null });
}

const TICKET_PARAM = 'ticket';
const PROJECT_PARAM = 'project';
const TICKET_ID = /^[A-Za-z][A-Za-z0-9]{0,31}-\d{1,9}$/;
const PROJECT_ID = /^[A-Za-z0-9][\w.-]{0,63}$/;

function capabilityRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  if (deps.capabilityFingerprint === undefined) return { status: HTTP_NOT_FOUND, body: { error: 'not_found' } };
  const ticket = query.get(TICKET_PARAM);
  const project = query.get(PROJECT_PARAM);
  if (ticket !== null && !TICKET_ID.test(ticket)) return badRequest(TICKET_PARAM);
  if (project !== null && !PROJECT_ID.test(project)) return badRequest(PROJECT_PARAM);
  const read = { fingerprint: deps.capabilityFingerprint(), now: deps.now(), withEvidence: true, ...(project === null ? {} : { workbenchProject: project }) };
  const scope = { scope: 'capability', excludes: CAPABILITY_EXCLUDES, fingerprint: read.fingerprint };
  if (ticket !== null) return ok({ ...scope, ticket: capabilityOf(deps.db, ticket, read) });
  const capped = capBySize(listCapabilities(deps.db, read), 'first');
  return ok({ ...scope, tickets: capped.items, truncated: capped.truncated });
}

const REROUTE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function reroutesRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (deps.capabilityFingerprint === undefined || deps.rerouteMode === undefined) return { status: HTTP_NOT_FOUND, body: { error: 'not_found' } };
  const now = deps.now();
  const since = new Date(now.getTime() - REROUTE_WINDOW_MS);
  const gate = rerouteGate(deps.db, weeklyCapabilityReport(deps.db, deps.capabilityFingerprint(), now), now);
  const recommendations = capBySize(recommendationsSince(deps.db, since).map(({ textFingerprint: _text, waitingOn, ...row }) => (viewer.chat && waitingOn !== undefined ? { ...row, waitingOn } : row)), 'first');
  const transfers = capBySize(transfersSince(deps.db, since).map(({ textFingerprint: _text, detail, ...row }) => (viewer.chat && detail !== undefined ? { ...row, detail } : row)), 'first');
  return ok({
    mode: deps.rerouteMode, gate, report: rerouteReport(deps.db, now),
    recommendations: recommendations.items, transfers: transfers.items, truncated: recommendations.truncated || transfers.truncated,
  });
}

const ROUTES = new Map<string, ApiRoute>([
  ['/api/capability', capabilityRoute],
  ['/api/reroutes', reroutesRoute],
  ['/api/events', eventsRoute],
  ['/api/queue', queueRoute],
  ['/api/directives', directivesRoute],
  ['/api/jobs', jobsRoute],
  ['/api/usage', (_query, deps) => ok({ ...deps.usage(), liveSettings: deps.liveSettings(), apiCredit: deps.apiCredit(), chatgpt: chatgptMeter(deps.db, deps.now()), claudeUsage: usageByTicket(deps.db, deps.now(), CLAUDE_USAGE_DAYS), claudeUsageBySource: usageBySource(deps.db, deps.now(), CLAUDE_USAGE_DAYS), leonUsageByCause: leonUsageByCause(deps.db, deps.now(), CLAUDE_USAGE_DAYS) })],
  [MODEL_STATS_PATH, (_query, deps) => ok(modelStats(deps.db, deps.now()))],
  ['/api/services', (_query, deps) => ok(servicesView(deps.db, deps.serviceKeys))],
  ['/api/holds', holdsRoute],
  ['/api/chat', chatRoute],
  ['/api/release-blocks', releaseBlocksRoute],
  ['/api/overview', (_query, deps, viewer) => ok(overviewView(deps, viewer))],
  ['/api/history', historyRoute],
  ['/api/traces', tracesRoute],
  ['/api/audit-findings', (_query, deps, viewer) => ok(auditFindingsView(deps.db, viewer.chat))],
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
  body: RunsBody;
}

export class ApiRouter {
  private runsCache: CachedBody | undefined;

  constructor(private readonly deps: ApiDeps) {}

  serve(res: ServerResponse, path: string, query: URLSearchParams, chat: boolean): void {
    const route: ApiRoute | undefined = path === RUNS_PATH ? (_query, _deps, viewer) => this.cachedRuns(viewer) : ROUTES.get(path);
    if (route === undefined) return sendClientJson(res, this.deps.redactor, HTTP_NOT_FOUND, { error: 'not_found' });
    const result = runRoute(route, path, query, this.deps, { chat });
    allowStatsReader(res, path, this.deps.statsReaderOrigin);
    sendClientJson(res, this.deps.redactor, result.status, result.body);
  }

  private cachedRuns(viewer: Viewer): ApiResult {
    const nowMs = this.deps.now().getTime();
    const cached = this.runsCache;
    if (cached !== undefined && nowMs - cached.atMs < RUNS_CACHE_MS) return ok(runsView(cached.body, viewer));
    const body = runsBody(this.deps);
    this.runsCache = { atMs: nowMs, body };
    return ok(runsView(body, viewer));
  }
}
