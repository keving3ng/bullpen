import type { ServerResponse } from 'node:http';
import { usageByTicket } from '../usage/usage-rows.js';
import { auditFindingsView } from '../audit/findings-lifecycle.js';
import { CAPABILITY_EXCLUDES, capabilityOf, listCapabilities } from '../triage/capability-ledger.js';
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
import type { TierSpend } from '../usage/failover.js';
import type { UsageStatus } from '../usage/pacer.js';
import { sendClientJson } from './client-json.js';
import { queueView, servicesView } from './heartbeat-view.js';
import { logWebError } from './log-error.js';
import { PROTOTYPE_PROJECT_PREFIX, publicEvent } from './chat-privacy.js';
import { overviewView } from './overview.js';
import { capBySize } from './size-cap.js';

export const API_PREFIX = '/api/';
/** Replay and paging cap for /api/events (and /api/chat). */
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
/** /api/runs is cached this long: it is the heaviest read and the UI may poll it. */
export const RUNS_CACHE_MS = 5_000;
/** The Usage tab's per-ticket Claude usage covers this many days. */
const CLAUDE_USAGE_DAYS = 7;

/** What the read API reads. Every source is data Bullpen already holds: no request waits on a network call. */
export interface ApiDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now(): Date;
  activeRuns(): RunSummary[];
  usage(): UsageStatus;
  /** BULLPEN-171: the API credit's current monthly window, its spend in it and its cap. Scans a month of events, so only /api/usage asks. */
  apiCredit(): TierSpend;
  /** BULLPEN-428: Kevin's live sprint, run limit and start pause settings in plain words, shown read-only on the Usage tab. */
  liveSettings(): string;
  /** Health keys of the configured services (`healthServiceKey` per project), in config order. */
  serviceKeys: string[];
  /** The time zone times are shown in on the front page (Toronto). */
  tz: string;
  /** BULLPEN-141: a ticket's last known Workbench status, so the front page leaves out tickets finished elsewhere. */
  ticketStatus?(ticket: string): string | undefined;
  /** BULLPEN-96: the daily shipped history, undefined until first built. */
  history(): HistoryFeed | undefined;
  /** BULLPEN-203: the current capability fingerprint (capability-ledger.ts); absent: /api/capability is not served. */
  capabilityFingerprint?(): string;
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

/** Without a session private events are dropped and the rest trimmed; ids and paging are unchanged (`lastId` still moves past them). */
function visible(events: StoredEvent[], viewer: Viewer): StoredEvent[] {
  return viewer.chat ? events : events.flatMap((event) => publicEvent(event) ?? []);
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

/** BULLPEN-397: the reviewer's reason for each recent blocked release, newest first, read-only, with a session only. */
function releaseBlocksRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const requested = parseNonNegativeInteger(query.get(LIMIT_PARAM));
  if (!requested.ok) return badRequest(LIMIT_PARAM);
  const limit = clampLimit(requested.value, DEFAULT_RELEASE_BLOCKS_LIMIT);
  return ok({ blocks: readReviewerBlocks(deps.db, limit) });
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

interface RunsBody {
  active: RunSummary[];
  ended: ReturnType<typeof listRecentRuns>;
}

function runsBody(deps: ApiDeps): RunsBody {
  return { active: deps.activeRuns(), ended: listRecentRuns(deps.db, { limit: ENDED_RUNS_LIMIT }) };
}

/** A prototype's ticket text is Kevin's reply to its bot, so a run's reason is left out without a session. */
function runsView(body: RunsBody, viewer: Viewer): RunsBody {
  if (viewer.chat) return body;
  const ended = body.ended.map((run) => {
    if (!run.project.startsWith(PROTOTYPE_PROJECT_PREFIX)) return run;
    const { reason: _reason, ...shown } = run;
    return shown;
  });
  return { ...body, ended };
}

/** The queue without the titles and reasons of prototype tickets for a viewer without a session. */
function queueRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  const view = queueView(deps.db);
  if (viewer.chat) return ok(view);
  const ready = view.ready.map((item) => (item.project.startsWith(PROTOTYPE_PROJECT_PREFIX) ? { ...item, title: '', reason: undefined } : item));
  return ok({ ...view, ready });
}

/** Directive and hold text comes from the chat: only a session sees it. The built-in rule 0 is fixed text. */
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

/** A proposed (inactive) standing rule is Leon's text, not Kevin's: shown, so Kevin can approve it, but marked. */
function directiveView(directive: Directive): Record<string, unknown> {
  return { ...directive, untrusted: directive.kind === 'standing' && !directive.active };
}

/** A job's prompt comes from the chat (session only); an unapproved or revoked one is not shown at all, as for Leon. */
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

/** Only with a session from Kevin's /web link (private, like the chat). 503 until the first build finishes, so a caller never mistakes "not built yet" for an empty history. */
function historyRoute(_query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (!viewer.chat) return { status: HTTP_UNAUTHORIZED, body: { error: 'login_required' } };
  const feed = deps.history();
  return feed === undefined ? { status: HTTP_UNAVAILABLE, body: { error: 'not_ready' } } : ok(feed);
}

const TICKET_PARAM = 'ticket';
const PROJECT_PARAM = 'project';
const TICKET_ID = /^[A-Za-z][A-Za-z0-9]{0,31}-\d{1,9}$/;
const PROJECT_ID = /^[A-Za-z0-9][\w.-]{0,63}$/;

/**
 * BULLPEN-203: the capability preflight's read-only result, for Workbench's milestone list (optionally one Workbench
 * `project`) and detail (`ticket`): revision, freshness, verdict, stable reason, remedy and owner. Ticket text (the
 * evidence) only with a session. Reads stored verdicts only: it never starts a run or asks Workbench.
 */
function capabilityRoute(query: URLSearchParams, deps: ApiDeps, viewer: Viewer): ApiResult {
  if (deps.capabilityFingerprint === undefined) return { status: HTTP_NOT_FOUND, body: { error: 'not_found' } };
  const ticket = query.get(TICKET_PARAM);
  const project = query.get(PROJECT_PARAM);
  if (ticket !== null && !TICKET_ID.test(ticket)) return badRequest(TICKET_PARAM);
  if (project !== null && !PROJECT_ID.test(project)) return badRequest(PROJECT_PARAM);
  const read = { fingerprint: deps.capabilityFingerprint(), now: deps.now(), withEvidence: viewer.chat, ...(project === null ? {} : { workbenchProject: project }) };
  const scope = { scope: 'capability', excludes: CAPABILITY_EXCLUDES, fingerprint: read.fingerprint };
  if (ticket !== null) return ok({ ...scope, ticket: capabilityOf(deps.db, ticket, read) });
  const capped = capBySize(listCapabilities(deps.db, read), 'first');
  return ok({ ...scope, tickets: capped.items, truncated: capped.truncated });
}

const ROUTES = new Map<string, ApiRoute>([
  ['/api/capability', capabilityRoute],
  ['/api/events', eventsRoute],
  ['/api/queue', queueRoute],
  ['/api/directives', directivesRoute],
  ['/api/jobs', jobsRoute],
  // BULLPEN-219: Claude usage per ticket over the last week, with no-ticket work as `unattributed` and estimated dollars.
  ['/api/usage', (_query, deps) => ok({ ...deps.usage(), liveSettings: deps.liveSettings(), apiCredit: deps.apiCredit(), claudeUsage: usageByTicket(deps.db, deps.now(), CLAUDE_USAGE_DAYS) })],
  ['/api/services', (_query, deps) => ok(servicesView(deps.db, deps.serviceKeys))],
  ['/api/holds', holdsRoute],
  ['/api/chat', chatRoute],
  ['/api/release-blocks', releaseBlocksRoute],
  ['/api/overview', (_query, deps, viewer) => ok(overviewView(deps, viewer))],
  ['/api/history', historyRoute],
  // BULLPEN-262: self-audit findings, counts and evidence links (titles only with a session). Read only.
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
    const route: ApiRoute | undefined = path === RUNS_PATH ? (_query, _deps, viewer) => this.cachedRuns(viewer) : ROUTES.get(path);
    if (route === undefined) return sendClientJson(res, this.deps.redactor, HTTP_NOT_FOUND, { error: 'not_found' });
    const result = runRoute(route, path, query, this.deps, { chat });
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
