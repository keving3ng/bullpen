import { createSeriesTapHandler } from './messaging/ask-series.js';
import { leonSystemPrompt } from './leon/persona.js';
import { handleUndoTap, isUndoTap } from './act-undo.js';
import { judgePendingTurns, createShadowJudgeRunner } from './shadow/judge.js';
import { createShadow } from './shadow/runner.js';
import { isShadowOn, SHADOW_PRIORITY } from './shadow/settings.js';
import { createVoiceHandler } from './voice.js';
import { createCaptureHandler, isCaptureTap } from './capture.js';
import { createWorkbenchArtifactUploader } from './clients/workbench-artifacts.js';
import { currentWaitRows, groupStaleWaits } from './stale-waits.js';
import type { StaleWaitGroup } from './stale-waits.js';
import { createKegPrototypesClient } from './clients/keg-prototypes.js';
import { createWorkbenchProjectSaver } from './clients/workbench-projects.js';
import { runPrototypeSync, syncPrototypes } from './prototypes/sync.js';
import { readBotkitToken } from './web/botkit-token.js';
import { Housekeeper, isHousekeepingTap } from './housekeeping/housekeeper.js';
import { loadTasks } from './housekeeping/load.js';
import { liveOverrideStatus } from './live-override-command.js';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createAuditRunner, runAudit } from './audit/agent.js';
import { latestAuditLine, learnedChangedLine } from './audit/report.js';
import { ensureTranscriptsDir, pruneTranscripts, transcriptsDirFor } from './audit/transcripts.js';
import { createBlogRunner, runBlogDraft } from './blog/draft.js';
import { publishApproved } from './blog/publish.js';
import { createKegClient, createKegMinterClient, createKegRequester } from './clients/keg.js';
import { createKegTicketStartsClient } from './clients/keg-ticket-starts.js';
import { createGitHubPullOpener, createGitHubPullReader, githubDeploymentProblem, githubUiSmokeProof, repoSlugOf } from './clients/github-pulls.js';
import { recordingOwnVersions } from './store/ticket-versions.js';
import { createWorkbenchAskClient, createWorkbenchQuestionClient, createWorkbenchAuditWriter, createWorkbenchLiveRecorder, createWorkbenchAuthInfoReader, createWorkbenchClient, createWorkbenchHistoryReader, createWorkbenchRunReporter, createWorkbenchUsageRowPoster, WorkbenchError } from './clients/workbench.js';
import { createAuthCutoverSource, sqliteAuthCutoverStore } from './creator-auth.js';
import { loadWorkbenchToken } from './workbench-token.js';
import { HistorySource } from './history/source.js';
import { logWebError } from './web/log-error.js';
import type { WorkbenchClient } from './clients/workbench.js';
import { githubTokenSecretOf, hasGuardedPush, healthServiceKey, kegServicesOf, PUSH_HEALTH_KEY_PREFIX } from './config.js';
import { isHumanOnlyTicket, isProtectedProject, protectedProjectOfTicket, refuseUntrustedSelfTicket, SELF_PROJECT } from './dispatch-authority.js';
import type { AppConfig, CoordUser, ProjectConfig } from './config.js';
import { spawnClaudeFromPath } from './coordinator/attempt.js';
import { createCoordExec } from './coordinator/coord-exec.js';
import { LiveCheckGate } from './coordinator/live-check.js';
import { createChromiumScreenshot, screenshotDepsWhen } from './coordinator/live-screenshot.js';
import { createGitRunner } from './coordinator/git.js';
import type { GitRunnerOptions } from './coordinator/git.js';
import { Supervisor } from './coordinator/supervisor.js';
import { containerMemoryLimit, memoryCapBytes, notifyCommand, realProcSource, ResourceGuard } from './coordinator/resource-guard.js';
import { getDirective, seedDirectiveZero } from './directives.js';
import { buildHealer } from './healing/build.js';
import type { Healer } from './healing/healer.js';
import { cgroupMemoryUsage, diskUsage, httpReachable } from './healing/probes.js';
import { realFsOps } from './fs-ops.js';
import { networkInterfaces } from 'node:os';
import { probeGithubToken } from './clients/github-credential.js';
import { createCredentialProbe, githubSecretNames, runCredentialProbe } from './coordinator/credential-probe.js';
import { createHealthServer } from './health.js';
import { createConnectionGuard } from './web/connection-guard.js';
import { assertNoCriticalLayoutProblems, logLayoutProblems, prepareDataDirs, warnIfIsolationDisabled } from './isolation.js';
import { createLeon, LEON_ADVISOR_TRIAL } from './leon/agent.js';
import { createTypingIndicator } from './messaging/typing-indicator.js';
import type { QueryFn } from './leon/agent.js';
import { prepareLeonEnv } from './leon/env.js';
import { buildLeonTools } from './leon/tools.js';
import { createMemoryReader } from './leon/tools-memory.js';
import { TurnContext } from './leon/turn-context.js';
import { createLeonNotify } from './leon/turn-notices.js';
import { startApprovedTicket } from './triage/start-now.js';
import { inactiveWorkbenchProjects, readyCandidates } from './scheduler/auto-dispatch.js';
import { createOrderingSweeper } from './scheduler/inferred-order.js';
import { createBriefRunner, createDigestRunner } from './messaging/brief.js';
import { createNotifier, runPendingResend } from './messaging/notifier.js';
import { answerEachOnce, createInboundLedger } from './messaging/inbound-ledger.js';
import { reportSafely } from './async.js';
import { isBotPhotoCommand, setPhotoFromCommand } from './messaging/bot-photo.js';
import type { BotPhotoDeps } from './messaging/bot-photo.js';
import { createGroupRouter, createGroupTapHandler, createTopicRouting, ensureTopic, forgetGoneTopic, sendToTopic, topicTarget } from './messaging/topics.js';
import type { TopicDeps } from './messaging/topics.js';
import { askWithImages } from './messaging/image-ask.js';
import { runStaleAskSweep } from './messaging/stale-asks.js';
import { runOutageRetrySweep } from './outage-retry.js';
import type { OutageService } from './outage-retry.js';
import type { Notifier } from './messaging/notifier.js';
import { overflowCapHandler } from './messaging/notice-text.js';
import { failoverStatusLine, tierSpend } from './usage/failover.js';
import { ActivityFlag, whileActive } from './office/activity.js';
import { buildOfficeSnapshot } from './office/snapshot-build.js';
import { createSnapshotPusher, pushAfterJob } from './office/snapshot-push.js';
import { createWorldFeedPusher, worldFeedOutages } from './office/world-feed-push.js';
import type { SnapshotPusher } from './office/snapshot-push.js';
import type { BlogPublisher } from './owner-commands.js';
import { createOwnerMessageRouter } from './owner-router.js';
import { workbenchTicketLookup } from './hold-command.js';
import { scheduleFirstCanaryRotation } from './rotation/first-run.js';
import { secretPolicies } from './rotation/policy.js';
import { createRotationRunner, createSecretsDue } from './rotation/rotate.js';
import type { RotationTicket } from './rotation/rotate.js';
import { createHeartbeatRunners } from './scheduler/heartbeat.js';
import { createReleaseJob, releaseProjectActive } from './release/create.js';
import type { ReleaseJob } from './release/job.js';
import { checkPushDeploy } from './scheduler/push-health.js';
import type { ProbeOutcome } from './scheduler/push-health.js';
import type { HeartbeatRunners } from './scheduler/heartbeat.js';
import { createPromptRunner } from './scheduler/prompt-runner.js';
import { Scheduler } from './scheduler/scheduler.js';
import type { JobRunner } from './scheduler/scheduler.js';
import { checkSecretShape, GITHUB_CLASSIC_PREFIX, GITHUB_FINE_GRAINED_PREFIX, OAUTH_TOKEN_PREFIX } from './secret-shape.js';
import { createKegTokenResolver, missingKegServices } from './keg-token-presence.js';
import { getSelfDeploy, SELF_DEPLOY_SERVICE } from './selfdeploy/submit.js';
import { runApiSpendCheck } from './usage/api-spend-loop.js';
import { reconcileUnreportedOverflowCharges } from './usage/overflow-reconcile.js';
import { SecretError, createSecretReader } from './secrets.js';
import type { SecretName } from './secrets.js';
import { DB_FILE_NAME, openDatabase } from './store/db.js';
import { applyCodeLifecycles, requeueCodeLifecycleTickets } from './project-lifecycle.js';
import { appendEvent } from './store/events.js';
import type { NewEvent } from './store/events.js';
import { jobReports, ROTATION_JOB_NAME, seedBuiltinJobs, syncAuditJobs, syncBlogJob, syncHousekeepingJobs, syncShadowJudgeJob } from './store/jobs.js';
import type { JobKind } from './store/jobs.js';
import { Redactor } from './store/redact.js';
import { meteredQuery } from './usage/model-calls.js';
import { createRunReports } from './coordinator/run-report.js';
import { createUsageRowSink } from './usage/usage-rows.js';
import type { UsageRowSink } from './usage/usage-rows.js';
import type { ModelWorkload } from './usage/model-calls.js';
import { perTurnTotals } from './usage/turn-cost.js';
import { buttonTapText, parseAskTap, recordAskTap } from './messaging/ask-buttons.js';
import { clearQueueOnce } from './messaging/decision-queue.js';
import { SETTLED_QUEUE_TICKETS } from './messaging/queue-settled.js';
import { approveTapReply, createBoardroomAskRunner, loadApproveToken } from './messaging/boardroom-asks.js';
import { runtimeDigestLine } from './runtime-parts.js';
import { grantOverrideOnTap } from './usage/override-offers.js';
import { createDependencySweeper } from './leon/dependency-unblock.js';
import { createTicketAnswerHandler } from './leon/ticket-decisions.js';
import { createTelegram } from './telegram.js';
import { createTicketStartGate } from './ticket-starts.js';
import { parseTriageTap } from './messaging/triage-buttons.js';
import type { TriageTap } from './messaging/triage-buttons.js';
import { runTriageQuery } from './triage/agent.js';
import { createRepoDocsReader } from './triage/repo-docs.js';
import { createMessageRouter, ROUTER_PRIORITY } from './message-router.js';
import { routerFacts } from './router-facts.js';
import { createTriageRunner, runTriage, sweepOnly, TRIAGE_PRIORITY } from './triage/runner.js';
import { capabilityFingerprint, weeklyCapabilityLine, weeklyCapabilityReport } from './triage/capability-ledger.js';
import type { CapabilityConfig } from './triage/capability-ledger.js';
import { createTriageTapHandler } from './triage/tap.js';
import { createTypedStartHandler } from './triage/typed-start.js';
import { healthUrlStatus } from './clients/health-url.js';
import { Pacer } from './usage/pacer.js';
import { createUsageProbe } from './usage/probe.js';
import { readingsFromRateLimitInfo } from './usage/readings.js';
import type { OwnerMessage, Telegram, TelegramSendOptions } from './telegram.js';
import { ApiRouter } from './web/api.js';
import { createTicketStatusCache } from './web/ticket-status-cache.js';
import { createClientGate } from './web/client-gate.js';
import { createProxyWatch } from './web/proxy-watch.js';
import { defaultSiteDir, loadStaticSite } from './web/static.js';
import { EventStream } from './web/stream.js';

const LEON_AGENT = 'bullpen-leon';
const HTTP_NOT_FOUND = 404;
/** X-Agent label of the supervisor's Keg minter calls (mint, revoke, catalog). */
const KEG_MINTER_AGENT = 'bullpen-supervisor';
/** BULLPEN-163: the standing directive whose `/revoke 0` pauses autonomous work, the release job included. */
const DIRECTIVE_ZERO = 0;
/** BULLPEN-163: the Workbench agent the release job closes shipped tickets as. */
const RELEASE_AGENT = 'bullpen-release';
/** The self-audit's own Workbench identity: it only creates and submits proposal documents. */
const AUDIT_AGENT = 'bullpen-audit';
/** When this process started; reported by /readyz?deep=1. */
const STARTED_AT = Date.now();
/** The blog drafter's Workbench identity: it only creates and submits review documents. */
const BLOG_AGENT = 'bullpen-blog';
/** Tess's Workbench identity: she lists tickets and moves needs_spec tickets to ready, cancelled or blocked. */
const TRIAGE_AGENT = 'bullpen-triage';
const HEARTBEAT_MS = 600_000;
const SHUTDOWN_REASON = 'shutdown';
const SHUTDOWN_WAIT_MS = 5_000;
const APP_ACTOR = 'bullpen';
/** Label on the rollback ticket a failed push-deploy health check files. */
const PUSH_HEALTH_LABEL = 'push-health';
/** BULLPEN-73: the exit code after a self-check shutdown for a stalled loop (non-zero, so any restart policy restarts it). */
const HEALING_EXIT_CODE = 75;

export interface AppDeps {
  fetch: typeof fetch;
  readSecretId: () => Promise<string>;
  /** PATH and HOME are passed through to Leon's Claude Code process (see prepareLeonEnv). */
  processEnv: NodeJS.ProcessEnv;
  port: number;
}

export interface App {
  /** Reconciles interrupted runs, starts the scheduler, Telegram polling and the health server. */
  start(): Promise<void>;
  /** Stops polling and the scheduler, stops active coordinators with reason `shutdown`, closes server and DB. */
  shutdown(): Promise<void>;
}

/** With isolation on, supervisor git runs as coord (no HOME, no global/system config). */
function gitRunnerOptions(config: AppConfig): GitRunnerOptions {
  if (config.coordUser === undefined) return {};
  return { user: config.coordUser };
}

function isDbOk(db: DatabaseSync): boolean {
  db.prepare('SELECT 1').get();
  return true;
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, resolve);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A healthy-or-not probe of a push project's health_url (200 is healthy). */
async function probeHealthUrl(url: string, fetchFn: typeof fetch): Promise<ProbeOutcome> {
  const status = await healthUrlStatus(url, url, fetchFn);
  const code = status.detail['status'];
  return { healthy: status.healthy, detail: typeof code === 'number' ? `HTTP ${code}` : 'no HTTP status' };
}

/** Resolves after `ms`, or at once when `signal` aborts (shutdown). */
function sleepUnref(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    // The listener goes when the timer fires, so listeners never pile up on the shared signal.
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitAtMost(work: Promise<unknown>, ms: number): Promise<void> {
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
  return Promise.race([work.then(() => undefined, () => undefined), timeout]);
}

/** Ready tickets across every configured project (the brief's Queue line). Rejects if any project fails. */
async function countReadyTickets(workbench: WorkbenchClient, projects: ProjectConfig[]): Promise<number> {
  const perProject = await Promise.all(projects.map((project) => workbench.listReady(project.workbenchProject)));
  return perProject.reduce((total, tickets) => total + tickets.length, 0);
}

/**
 * github-token, the Keg CLI clone's github-keg-cli-token (BULLPEN-63) and every project's own GitHub token
 * (github_token_secret, BULLPEN-61). github-keg-cli-token is normally absent until Kevin stores it (one extra vault read
 * per boot, nothing logged). A missing or unreadable one is
 * not reported here: coordinators fail on it when they start.
 */
async function staleWaitsOrReport(db: DatabaseSync, redactor: Redactor, read: () => Promise<StaleWaitGroup[]>): Promise<StaleWaitGroup[]> {
  try {
    return await read();
  } catch (error) {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'stale_waits', message: error instanceof Error ? error.message : String(error) } });
    return [];
  }
}

async function warnIfGithubTokenMalformed(getSecret: (name: SecretName) => Promise<string>, db: DatabaseSync, redactor: Redactor, projects: readonly ProjectConfig[]): Promise<void> {
  for (const name of githubSecretNames(projects)) {
    try {
      checkSecretShape(db, redactor, name, await getSecret(name), [GITHUB_FINE_GRAINED_PREFIX, GITHUB_CLASSIC_PREFIX]);
    } catch {
      continue;
    }
  }
}

/** Creates the root-only transcripts dir and prunes it (boot). A failure is logged: coordinators then run without a tee. */
/** BULLPEN-172: re-prices the $10 charges that runs killed without a cost report got before the estimator. Never stops startup. */
function reconcileOverflowCharges(db: DatabaseSync, redactor: Redactor, dir: string): void {
  try {
    const corrected = reconcileUnreportedOverflowCharges(db, redactor, dir, new Date());
    if (corrected > 0) appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'overflow_reconcile', corrected } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'overflow_reconcile', message } });
  }
}

function prepareTranscripts(db: DatabaseSync, redactor: Redactor, dir: string): void {
  try {
    ensureTranscriptsDir(dir);
    pruneTranscripts(dir, new Date());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'transcripts', message } });
  }
}

interface AuditQueryDeps {
  getSecret: (name: 'claude-oauth-token') => Promise<string>;
  buildEnv: (oauthToken: string) => Record<string, string>;
  cwd: string;
  pacer: Pick<Pacer, 'observe'>;
  /** BULLPEN-161: each finished query is logged as a `model_call` of this workload. */
  meter: { db: DatabaseSync; redactor: Redactor; usageRows: UsageRowSink; workload: ModelWorkload };
}

/**
 * The audit's (and the blog drafter's and Tess's) SDK query: its own process on a freshly read OAuth token in Leon's env shape (never the
 * overflow key), cwd the data dir. Its usage readings feed the pacer like Leon's.
 */
function auditQuery(deps: AuditQueryDeps): QueryFn {
  return meteredQuery((params) => (async function* () {
    const env = deps.buildEnv(await deps.getSecret('claude-oauth-token'));
    for await (const message of query({ ...params, options: { ...params.options, env, cwd: deps.cwd } })) {
      if (message.type === 'rate_limit_event') deps.pacer.observe(readingsFromRateLimitInfo(message.rate_limit_info, 'leon', new Date().toISOString()));
      yield message;
    }
  })(), deps.meter.db, deps.meter.redactor, deps.meter.workload, deps.meter.usageRows);
}

interface LateBindings {
  telegram: Telegram | undefined;
  notifier: Notifier | undefined;
  heartbeat: HeartbeatRunners | undefined;
  /** The office snapshot push; undefined while BULLPEN_BLOG_PUBLISH_URL is unset. */
  officePush: SnapshotPusher | undefined;
  /** BULLPEN-73: the self-check, whose dispatch hold the supervisor reads at every dispatch. */
  healer: Healer | undefined;
  /** BULLPEN-191: the release job, whose hold the supervisor reads at every autonomous dispatch. */
  releaseJob: ReleaseJob | undefined;
}

/** Builds every long-lived component. Throws (before touching the network except the vault) on bad config or secrets. */
export async function buildApp(config: AppConfig, deps: AppDeps): Promise<App> {
  // R16: data layout and ownership first, so the DB is opened in a root-only data dir.
  const guardedProjects = config.projects.filter(hasGuardedPush).map((project) => project.name);
  const layoutProblems = prepareDataDirs(config.dataDir, config.coordUser, realFsOps, config.projects.map((project) => project.name), {
    user: config.guardedCoordUser,
    projectNames: guardedProjects,
  }, { user: config.prototypeCoordUser, projectNames: [] });
  assertNoCriticalLayoutProblems(layoutProblems);
  const db = openDatabase(join(config.dataDir, DB_FILE_NAME));
  // BULLPEN-199: docs projects Kevin let change code run the code lifecycle, before anything reads a project's kind.
  applyCodeLifecycles(db, config.projects, isProtectedProject);
  // BULLPEN-203: the capability ledger reads the live project list (lifecycle changes included) on every use.
  const capabilityConfig: CapabilityConfig = { get projects() { return config.projects; }, isProtected: isProtectedProject };
  seedDirectiveZero(db);
  seedBuiltinJobs(db, config.heartbeatMinutes);
  syncAuditJobs(db, config.factoryPhase);
  syncBlogJob(db, config.blogSchedule);
  syncShadowJudgeJob(db, isShadowOn(config.shadow));
  const housekeepingTasks = await loadTasks();
  syncHousekeepingJobs(db, housekeepingTasks);
  const redactor = new Redactor();
  // Coordinator, 24 Dec 2026: the one-time queue clear. It runs once, at the first start after this release; later starts find its event and do nothing.
  clearQueueOnce({ db, redactor, now: () => new Date() }, SETTLED_QUEUE_TICKETS);
  logLayoutProblems(db, redactor, layoutProblems);
  const transcriptsDir = transcriptsDirFor(config.dataDir);
  prepareTranscripts(db, redactor, transcriptsDir);
  reconcileOverflowCharges(db, redactor, transcriptsDir);
  warnIfIsolationDisabled(db, redactor, config.coordUser);
  const secrets = createSecretReader({
    baoAddr: config.baoAddr,
    roleId: config.baoRoleId,
    readSecretId: deps.readSecretId,
    fetch: deps.fetch,
    redactor,
  });
  const getSecret = (name: SecretName): Promise<string> => secrets.getSecret(name);
  // Mint-only: the supervisor mints per-run credentials with it; presence reads the catalog with it.
  const kegMinter = createKegMinterClient({ baseUrl: config.kegUrl, agent: KEG_MINTER_AGENT, fetch: deps.fetch });
  // getSecret registers every value it reads (the minter token included) with the redactor.
  const { readServiceKegToken, hasServiceKegToken, hasDispatchKegToken, readMinterToken } = createKegTokenResolver(getSecret, {
    catalog: (minterToken) => kegMinter.serviceCatalog(minterToken),
  });
  // The minter token reads Bullpen's own self-deploy list (B5): the brief and Leon's self_deploy_status.
  const listOwnSelfDeploys = async (sinceIso: string) => {
    const minterToken = await readMinterToken();
    if (minterToken === undefined) throw new SecretError('vault_secret_missing', 'keg-minter-token');
    return kegMinter.listSelfDeploys(sinceIso, minterToken);
  };

  // BENCH-85: one Bullpen token for every Workbench client, main process only (never in a coordinator env).
  const workbenchToken = await loadWorkbenchToken(getSecret, (payload) => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { ...payload } });
  });
  // BULLPEN-220: the approve-only token; without it, no Ask is posted and no Approve button acts.
  const approveToken = await loadApproveToken(getSecret, (message) => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'approve_token', message } });
  });
  const approveAsks = approveToken === undefined ? undefined : createWorkbenchAskClient({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: approveToken });
  // BULLPEN-219: Claude usage rows, stored first and posted to Workbench; a pending row goes with the next post.
  // The sink tells each failure once (say, a Workbench without the endpoint yet), not on every turn.
  const usageRows = createUsageRowSink({
    db,
    poster: createWorkbenchUsageRowPoster({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'usage_rows', message } }),
  });
  void usageRows.flush();
  // BULLPEN-222: each run's report, stored first; one Workbench did not take goes with the next run's end or startup.
  const runReports = createRunReports({
    db,
    reporter: (agent) => createWorkbenchRunReporter({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken }),
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'run_report', message } }),
    now: () => new Date(),
  });
  void runReports.flush();
  // BULLPEN-54: every client notes the version Bullpen's own writes leave a ticket at (the autonomous cap's reset).
  const workbenchFor = (agent: string): ReturnType<typeof createWorkbenchClient> =>
    recordingOwnVersions(createWorkbenchClient({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken }), db, () => new Date());
  // BENCH-85 / BULLPEN-49: Workbench's auth cutover, shared by Tess's provenance and the self-ticket dispatch gate.
  const authCutover = createAuthCutoverSource({
    store: sqliteAuthCutoverStore(db),
    // A Workbench before bench-auth has no /api/auth/info: no cutover. Any other failure fails closed.
    isAbsent: (error) => error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND,
    read: createWorkbenchAuthInfoReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    onReadFailure: (reason) => {
      appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'workbench_auth_info', reason } });
    },
  });
  // Status reads use the per-service token when one exists; nothing is minted for a read.
  const kegWithToken = createKegClient({
    baseUrl: config.kegUrl,
    agent: LEON_AGENT,
    getToken: async (service) => {
      const token = await readServiceKegToken(service);
      if (token === undefined) throw new SecretError('vault_secret_missing', `keg-token-${service}`);
      return token;
    },
    fetch: deps.fetch,
  });
  // Minted-only services (no per-service token) are read from the project's own health URL (BULLPEN-25).
  // push projects with a health_url are checked under `push:<name>`; none and projects without a health_url are never checked.
  const healthUrlByService = new Map<string, string>();
  for (const project of config.projects) {
    const key = healthServiceKey(project);
    if (key !== undefined && project.healthUrl !== undefined) healthUrlByService.set(key, project.healthUrl);
  }
  const keg = {
    serviceStatus: async (service: string) => {
      if (!service.startsWith(PUSH_HEALTH_KEY_PREFIX) && (await hasServiceKegToken(service))) return kegWithToken.serviceStatus(service);
      const url = healthUrlByService.get(service);
      if (url === undefined) throw new Error(`no health URL configured for ${service}`);
      return healthUrlStatus(service, url, deps.fetch);
    },
  };
  // BULLPEN-157: a stale usage reading is refreshed through the SDK's usage call on a query that never runs a turn
  // (no model tokens), at most once every 5 min, before the pacer would refuse a start as stale_usage.
  const usageProbe = createUsageProbe({
    query,
    env: async () => prepareLeonEnv({ oauthToken: await getSecret('claude-oauth-token'), processEnv: deps.processEnv, dataDir: config.dataDir }),
    cwd: config.dataDir,
    db,
    redactor,
    now: () => new Date(),
  });
  const pacer = new Pacer({
    db,
    redactor,
    tz: config.tz,
    now: () => new Date(),
    probe: usageProbe,
    limits: { daytime: config.runLimits.daytime, sprint: config.runLimits.sprint },
  });
  // Telegram and the notifier are built after the supervisor (the bot token comes from the vault),
  // so the supervisor's notices go through this late-bound notify. The heartbeat runners need the
  // supervisor and Leon, so the supervisor's run-end hook reaches them late-bound too.
  // Push-deploy health watches (B5): tracked so shutdown ends them before the DB closes.
  const pushWatchAbort = new AbortController();
  const pushWatches = new Set<Promise<void>>();
  const late: LateBindings = { telegram: undefined, notifier: undefined, heartbeat: undefined, officePush: undefined, healer: undefined, releaseJob: undefined };
  const prototypeKeg = createKegPrototypesClient({
    baseUrl: config.kegUrl,
    agent: KEG_MINTER_AGENT,
    fetch: deps.fetch,
    getToken: async () => {
      const minterToken = await readMinterToken();
      if (minterToken === undefined) throw new SecretError('vault_secret_missing', 'keg-minter-token');
      return minterToken;
    },
  });
  // BULLPEN-90: the independent live check of every done of a Keg or push project (a fresh, tool-less checker on
  // the live site; Keg's release record; before and after screenshots for Kevin).
  const kegReleases = createKegRequester(config.kegUrl, KEG_MINTER_AGENT, deps.fetch);
  const liveCheck = new LiveCheckGate({
    query: auditQuery({ getSecret, buildEnv: (oauthToken) => buildLeonEnv(oauthToken), cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'live_check' } }),
    fetch: deps.fetch,
    redact: (text) => redactor.redact(text),
    dataDir: config.dataDir,
    now: () => Date.now(),
    perProject: config.liveCheckProjects,
    diffRoutes: config.screenshotDiffRoutes,
    sleep: (ms) => sleepUnref(ms, pushWatchAbort.signal),
    releases: (service, token) => kegReleases({ method: 'GET', path: `/api/services/${encodeURIComponent(service)}/releases`, token }),
    deployJob: (jobId, token) => kegReleases({ method: 'GET', path: `/api/jobs/${encodeURIComponent(jobId)}`, token }),
    // Prototypes: containers cannot reach their addresses, so Keg's own health check of the release is read.
    prototypeHealth: async (name) => (await prototypeKeg.list()).items.find((item) => item.name === name)?.health ?? undefined,
    // Push projects: GitHub's deployment record of the commit (Pages or a CI deploy), read with the project's own token.
    pushDeployment: async (project, commit) => {
      const slug = repoSlugOf(project.repo);
      if (slug === undefined) return `${project.repo} is not a GitHub repository Bullpen can read deployments of`;
      const token = await getSecret(githubTokenSecretOf(project));
      redactor.register(token);
      return githubDeploymentProblem({ fetch: deps.fetch }, slug, commit, token);
    },
    // BULLPEN-134: the commit's ui-smoke CI screenshots (proof ui_smoke, vivisualizer), read with the project's own token.
    uiSmoke: async (project, commit) => {
      const slug = repoSlugOf(project.repo);
      if (slug === undefined) return { kind: 'failed', reason: `${project.repo} is not a GitHub repository Bullpen can read CI screenshots of` };
      const token = await getSecret(githubTokenSecretOf(project));
      redactor.register(token);
      return githubUiSmokeProof({ fetch: deps.fetch }, slug, commit, token);
    },
    // Off unless BULLPEN_SCREENSHOTS=on. Directive #27: the browser runs only as its own user (never coord).
    ...screenshotDepsWhen(config.screenshots, {
      screenshot: createChromiumScreenshot({ dataDir: config.dataDir, user: config.screenshotUser, exec: createCoordExec(config.screenshotUser) }),
      sendScreenshots: async ({ caption, before, after }) => {
        if (late.telegram === undefined) throw new Error('telegram is not started');
        await late.telegram.sendPhotos(caption, [before, after]);
      },
    }),
    log: (runId, stage, message) => {
      appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { runId, stage, message } });
    },
  });
  // BULLPEN-122: Leon's project group: which topic a notice goes to, creating a project's topic on first use.
  const topicDeps: TopicDeps = {
    db,
    redactor,
    now: () => new Date(),
    projects: () => config.projects,
    createTopic: async (chatId, name) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      return late.telegram.createTopic(chatId, name);
    },
  };
  // BULLPEN-153: /readyz always reports the credential's state; the probe itself runs only with BULLPEN_CREDENTIAL_PROBE=on.
  const credentialProbe = createCredentialProbe({ db, redactor, check: (token) => probeGithubToken(deps.fetch, token), getSecret, projects: () => config.projects, now: () => new Date() });
  const supervisor = new Supervisor({
    liveCheck,
    questions: createWorkbenchQuestionClient({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
    // BULLPEN-122: a blocked design ticket's screenshots and question go to the project's topic.
    askWithImages: (question) => askWithImages({
      db,
      redactor,
      projects: config.projects,
      workbench: workbenchFor(LEON_AGENT),
      now: () => new Date(),
      notify: async (notice) => {
        if (late.notifier === undefined) throw new Error('the notifier is not started');
        return late.notifier.notify(notice);
      },
      sendPhotos: async (caption, photos, topic) => {
        if (late.telegram === undefined) throw new Error('telegram is not started');
        const telegram = late.telegram;
        await sendToTopic(topicDeps, topic, (target) => telegram.sendPhotos(caption, photos, target));
      },
    }, question),
    prototypeRepoToken: async (name, mintedToken) => {
      const token = await prototypeKeg.repoToken(name, mintedToken);
      redactor.register(token);
      return token;
    },
    db,
    redactor,
    config,
    pacer,
    workbench: workbenchFor,
    artifacts: (agent) => createWorkbenchArtifactUploader({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken }),
    audit: (agent) => createWorkbenchAuditWriter({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken }),
    runReports,
    usageRows,
    getSecret,
    git: createGitRunner(gitRunnerOptions(config)),
    // The docs-only check runs git as Bullpen itself, in a directory no coordinator can write.
    trustedGit: createGitRunner(),
    spawnClaude: spawnClaudeFromPath,
    now: () => new Date(),
    heartbeatMs: HEARTBEAT_MS,
    // BULLPEN-61: PR-mode projects' pull requests, read with each project's own GitHub token.
    githubPulls: createGitHubPullReader({ fetch: deps.fetch }),
    githubPullOpener: createGitHubPullOpener({ fetch: deps.fetch }),
    transcriptsDir,
    kegMinter,
    // A bullpen run whose container was replaced by its own self-deploy is finished from Keg's record.
    kegSelfDeploys: {
      getSelfDeploy: (id, minterToken) => getSelfDeploy({ kegUrl: config.kegUrl, agent: KEG_MINTER_AGENT, token: minterToken }, id, deps.fetch),
      // BULLPEN-187: a retried coordinator is told which self-deploys its run already asked for.
      listSelfDeploys: (sinceIso, minterToken) => kegMinter.listSelfDeploys(sinceIso, minterToken),
    },
    // Fire-and-forget: the supervisor never waits on a heartbeat (which may itself be in a Leon turn).
    onRunEnd: (run) => {
      void late.officePush?.();
      const heartbeat = late.heartbeat;
      if (heartbeat === undefined) return;
      void heartbeat.afterRunEnd(run);
    },
    // B5: a done push project's deploy is watched in the background; trouble files a P1 ticket and one notice.
    onPushDeployDone: ({ project, ticket, commit }) => {
      // Never throws (a closed DB after shutdown included): a watch must not become an unhandled rejection.
      const record = (kind: 'error' | 'health', payload: Record<string, unknown>): void => {
        if (pushWatchAbort.signal.aborted) return;
        try {
          appendEvent(db, redactor, { actor: APP_ACTOR, kind, project: project.name, ticket, payload });
        } catch {
          // Nothing else can be done with a failed event write.
        }
      };
      const logError = (stage: string, message: string): void => record('error', { stage, message });
      const watching = checkPushDeploy(project, commit, {
        probe: (url) => probeHealthUrl(url, deps.fetch),
        sleep: (ms) => sleepUnref(ms, pushWatchAbort.signal),
        stopped: () => pushWatchAbort.signal.aborted,
        now: () => Date.now(),
        fileTicket: async (input) => {
          const filed = await workbenchFor(LEON_AGENT).createTicket({ ...input, labels: [PUSH_HEALTH_LABEL], status: 'ready' });
          return filed.id;
        },
        notify: async (notice) => {
          if (late.notifier === undefined) throw new Error('notifier is not started');
          await late.notifier.notify(notice);
        },
        logError,
      });
      const tracked: Promise<void> = watching.then(
        (result) => record('health', { source: 'push_deploy', result, ok: result !== 'unhealthy', commit: commit ?? null }),
        (error: unknown) => logError('push_health', error instanceof Error ? error.message : String(error)),
      ).finally(() => pushWatches.delete(tracked));
      pushWatches.add(tracked);
    },
    // BULLPEN-73: memory pressure, a full disk or an unreachable service holds every dispatch until it clears.
    dispatchHold: () => late.healer?.holdReason(),
    // BULLPEN-191: while a release waits for the active runs to end (or runs), automatic starts are held.
    releaseHold: () => late.releaseJob?.holdReason(),
    // BULLPEN-151: Kevin's own start during a GitHub credential pause re-probes first (only with the probe on).
    ...(config.credentialProbe ? { recheckGithubCredentials: () => credentialProbe.probeAll() } : {}),
    // BULLPEN-56: the one-tap notice when a self-deploy parks for Kevin's keg-stamper approval, and its resolution line.
    notify: async (notice) => {
      if (late.notifier === undefined) throw new Error('notifier is not started');
      return late.notifier.notify(notice);
    },
    // BULLPEN-100: the park notice is edited in place once its self-deploy resolved.
    editNotice: async (ref, update) => {
      if (late.notifier === undefined) throw new Error('notifier is not started');
      return late.notifier.editByRef(ref, update);
    },
    onOverflowCap: overflowCapHandler(
      async (notice) => {
        if (late.notifier === undefined) throw new Error('notifier is not started');
        return late.notifier.notify(notice);
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'overflow_cap_notice', message } });
      },
    ),
  });

  const telegramToken = await getSecret('telegram-bot-token');
  const oauthToken = await getSecret('claude-oauth-token');
  // Shape problems are logged, never fatal: Leon's first turn tells Kevin what to fix.
  checkSecretShape(db, redactor, 'claude-oauth-token', oauthToken, [OAUTH_TOKEN_PREFIX]);
  await warnIfGithubTokenMalformed(getSecret, db, redactor, config.projects);
  const buildLeonEnv = (token: string): Record<string, string> =>
    prepareLeonEnv({ oauthToken: token, processEnv: deps.processEnv, dataDir: config.dataDir });
  const startupEnv = buildLeonEnv(oauthToken);

  // Telegram and Leon reference each other (Leon's notices send; Telegram's onMessage calls Leon).
  // The notifier is the only caller of Telegram's send.
  const notifier = createNotifier({
    db,
    redactor,
    tz: config.tz,
    now: () => new Date(),
    send: async (text, opts) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      const layout = opts.layout === true;
      const sendOptions: TelegramSendOptions = { silent: opts.silent, layout };
      if (opts.buttons !== undefined) sendOptions.buttons = opts.buttons;
      if (opts.noLinkPreview === true) sendOptions.noLinkPreview = true;
      if (opts.skipChunks !== undefined) sendOptions.skipChunks = opts.skipChunks;
      if (opts.noRetry === true) sendOptions.noRetry = true;
      const target = topicTarget(db, opts.topic);
      if (target !== undefined) sendOptions.target = target;
      return late.telegram.send(text, sendOptions);
    },
    topicReady: (topic) => ensureTopic(topicDeps, topic),
    topicGone: (topic, error) => forgetGoneTopic(topicDeps, topic, error),
    edit: async (messageId, text, opts) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      // BULLPEN-193: a question in a project topic is edited in Leon's group; a topic that is gone fails the edit.
      const target = opts.topic === undefined ? undefined : topicTarget(db, opts.topic);
      if (opts.topic !== undefined && target === undefined) throw new Error('the topic is gone');
      await late.telegram.edit(messageId, text, opts.buttons ?? [], opts.layout, target);
    },
    remove: async (messageId) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      await late.telegram.remove(messageId);
    },
    decisionQueue: config.decisionQueue,
    logOwner: {
      workbench: workbenchFor(LEON_AGENT),
      projects: config.projects,
      fallbackProject: config.projects.find((project) => project.name === SELF_DEPLOY_SERVICE)?.workbenchProject ?? SELF_DEPLOY_SERVICE,
    },
  });
  late.notifier = notifier;
  const turn = new TurnContext();
  const leonWorkbench = workbenchFor(LEON_AGENT);
  const saveProject = createWorkbenchProjectSaver({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken });
  const prototypeSync = (): Promise<void> => syncPrototypes({
    db,
    redactor,
    now: () => new Date(),
    notify: (notice) => notifier.notify(notice),
    keg: prototypeKeg,
    workbench: leonWorkbench,
    saveProject,
    projects: config.projects,
    prepareProject: (project) => {
      logLayoutProblems(db, redactor, prepareDataDirs(config.dataDir, config.coordUser, realFsOps, [...config.projects, project].map((each) => each.name), {
        user: config.guardedCoordUser,
        projectNames: guardedProjects,
      }, {
        user: config.prototypeCoordUser,
        projectNames: [...config.projects, project].filter((each) => each.prototype !== undefined).map((each) => each.name),
      }));
    },
  });
  // BULLPEN-74: Kevin's keg-stamper decisions on starting protected projects' tickets, read with the minter token.
  const ticketStarts = createTicketStartGate({
    db,
    redactor,
    keg: createKegTicketStartsClient({
      baseUrl: config.kegUrl,
      agent: KEG_MINTER_AGENT,
      fetch: deps.fetch,
      getToken: async () => {
        const minterToken = await readMinterToken();
        if (minterToken === undefined) throw new SecretError('vault_secret_missing', 'keg-minter-token');
        return minterToken;
      },
    }),
    workbench: leonWorkbench,
    now: () => new Date(),
  });
  // Leon's memory tools read coord areas only as coord.
  // BULLPEN-62: a guarded project's area is read as the guarded user (never as coord, which cannot enter it).
  const leonMemory = {
    dataDir: config.dataDir,
    fs: realFsOps,
    exec: createCoordExec(config.coordUser),
    ...(config.guardedCoordUser === undefined ? {} : { guardedExec: createCoordExec(config.guardedCoordUser) }),
    ...(config.prototypeCoordUser === undefined ? {} : { prototypeExec: createCoordExec(config.prototypeCoordUser) }),
  };
  const leonNotify = createLeonNotify(turn, (notice) => notifier.notify(notice));
  const leonTools = buildLeonTools({ db, redactor, projects: config.projects, workbench: leonWorkbench, keg, selfDeploys: listOwnSelfDeploys, secretStoreHealth: () => secrets.checkHealth(), supervisor, notify: leonNotify.notify, turn, pacer, tz: config.tz, selfTrustedCreators: config.selfTrustedCreators, authCutover, memory: leonMemory, ticketStarts, prototypes: prototypeKeg, actThenTell: config.actThenTell, ticketPriority: config.ticketPriority, usageTarget: config.usageTarget, usageOverride: config.usageOverride, runtimeSettings: config.runtimeSettings, failoverLine: () => failoverStatusLine(db, config.failoverCaps, new Date(), config.tz) });
  const leon = createLeon({
    // BULLPEN-129: the Haiku-plus-Opus-advisor trial, only with BULLPEN_LEON_ADVISOR=on.
    ...(config.leonAdvisor ? LEON_ADVISOR_TRIAL : {}),
    systemPrompt: leonSystemPrompt({ actThenTell: config.actThenTell, trustedStarts: config.trustedStarts }),
    query: meteredQuery(perTurnTotals(query, db), db, redactor, 'leon_chat', usageRows),
    tz: config.tz,
    turn,
    db,
    redactor,
    tools: leonTools,
    shadow: createShadow({
      query, db, redactor, settings: config.shadow, tools: leonTools, systemPrompt: leonSystemPrompt({ actThenTell: config.actThenTell, trustedStarts: config.trustedStarts }),
      env: () => startupEnv, cwd: config.dataDir, now: () => new Date(),
      admit: async () => (await pacer.admit({ priority: SHADOW_PRIORITY, activeRuns: supervisor.activeRuns().length })).allow,
    }),
    env: () => startupEnv,
    getSecret,
    buildEnv: buildLeonEnv,
    cwd: config.dataDir,
    // Read at each turn: prototypes come and go without a restart.
    get projectNames() {
      return config.projects.map((project) => project.name);
    },
    onRateLimit: (info) => pacer.observe(readingsFromRateLimitInfo(info, 'leon', new Date().toISOString())),
  });

  const now = (): Date => new Date();
  const policies = secretPolicies(config.canaryMaxAgeDays);
  const secretsDue = createSecretsDue({ db, redactor, tz: config.tz, now, secrets, writes: config.rotationWrites, policies });
  // BULLPEN-163: ships unreleased merges to main through Keg's gated self-deploy, on each heartbeat before its starts (BULLPEN-417).
  const releaseJob = createReleaseJob({
    db, redactor, config, supervisor, kegMinter, minterAgent: KEG_MINTER_AGENT,
    autonomyAllowed: async () => getDirective(db, DIRECTIVE_ZERO)?.active === true && (await releaseProjectActive(leonWorkbench, config.projects)),
    isTrustedAnchor: async (ticket) => refuseUntrustedSelfTicket(ticket, SELF_PROJECT, config.projects, config.selfTrustedCreators, await authCutover()) === undefined, readMinterToken, fetch: deps.fetch,
    trustedGit: createGitRunner(), workbench: workbenchFor(RELEASE_AGENT), recordLiveRelease: createWorkbenchLiveRecorder({ baseUrl: config.workbenchUrl, agent: RELEASE_AGENT, fetch: deps.fetch, token: workbenchToken }), notify: (notice) => notifier.notify(notice),
  });
  late.releaseJob = releaseJob;
  // One instance: heartbeat, overnight kickoff and the run-end hook serialise on it.
  const heartbeat = createHeartbeatRunners({
    db,
    redactor,
    tz: config.tz,
    projects: config.projects,
    runLimits: config.runLimits,
    workbench: leonWorkbench,
    supervisor,
    pacer,
    hasKegToken: hasDispatchKegToken,
    selfTrustedCreators: config.selfTrustedCreators,
    authCutover,
    keg,
    leon,
    now,
    secretsDue,
    ticketStarts,
    trustedStarts: config.trustedStarts,
    // BULLPEN-52: each beat and run end starts the top runnable #0 ticket of every idle repo.
    dispatcher: supervisor,
    // BULLPEN-58: docs repos changed since Bullpen's last docs check (a late push from a leftover coordinator).
    docsGaps: () => supervisor.checkDocsGaps(),
    // BULLPEN-66: a ticket blocked on a dependency goes Ready once that dependency is done (full sweeps rate-bounded).
    unblockDependencies: createDependencySweeper({ db, redactor, projects: config.projects, workbench: leonWorkbench }, now),
    // BULLPEN-318: Ready P1-P3 tickets naming the same code wait for each other (inferred, cleared when the earlier ends).
    inferOrdering: createOrderingSweeper({ db, redactor, projects: config.projects, workbench: leonWorkbench, now }),
    ...(releaseJob === undefined ? {} : { release: releaseJob }),
    // BULLPEN-260: a kgeng.dev/world publication outage wakes Leon once, as a failing check.
    outages: () => worldFeedOutages(db),
  });
  late.heartbeat = heartbeat;
  // The public office map (BULLPEN-29): pushed after each heartbeat and each run end, only when kgeng.dev's origin is set.
  const triageActivity = new ActivityFlag();
  const snapshotPush = config.blogPublishUrl === undefined ? undefined : createSnapshotPusher({
    db,
    redactor,
    baseUrl: config.blogPublishUrl,
    fetch: deps.fetch,
    getSecret,
    now,
    snapshot: () => buildOfficeSnapshot({
      db,
      projects: config.projects,
      publicProjects: config.publicProjects,
      now,
      activeRuns: () => supervisor.activeRuns(),
      leonBusy: () => turn.isOpen(),
      triageBusy: () => triageActivity.isActive(),
    }),
  });
  // BULLPEN-96: the daily shipped history, private like the rest of the web; never part of the public snapshot. The
  // city's world feed (below) sends the same history's {project, day} pairs: one source for both.
  const history = new HistorySource({
    db,
    workbench: createWorkbenchHistoryReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    timeZone: config.tz,
    now,
    onError: (error) => logWebError(db, redactor, 'history', error),
  });
  // BULLPEN-121: the shipped-change feed for kgeng.dev/world goes out on the same triggers, right after the snapshot.
  const worldPush = config.blogPublishUrl === undefined ? undefined : createWorldFeedPusher({
    db, redactor, baseUrl: config.blogPublishUrl, fetch: deps.fetch, getSecret, now, projects: config.projects, publicProjects: config.publicProjects,
    history: () => history.current(), signal: pushWatchAbort.signal,
  });
  // BULLPEN-260: the two publishers run side by side, so a snapshot back-off never holds the world feed (or the reverse).
  const officePush: SnapshotPusher | undefined = snapshotPush === undefined ? undefined : async () => {
    await Promise.all([snapshotPush(), worldPush?.()]);
  };
  late.officePush = officePush;
  const withOfficePush = (runner: JobRunner): JobRunner => (officePush === undefined ? runner : pushAfterJob(runner, officePush));
  const briefDeps = {
    db,
    redactor,
    notifier,
    tz: config.tz,
    now,
    readyCount: () => countReadyTickets(leonWorkbench, config.projects),
    missingKegTokens: () => missingKegServices(kegServicesOf(config.projects), hasDispatchKegToken),
    auditLine: () => latestAuditLine(db, now()),
    learnedLine: () => learnedChangedLine(db, now()),
    staleWaits: () => staleWaitsOrReport(db, redactor, () => currentWaitRows({ db, projects: config.projects, inactiveProjects: async () => inactiveWorkbenchProjects(leonWorkbench), listTasks: (projectId, status) => leonWorkbench.listTasks(projectId, status), onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'stale_waits', message } }) }).then((rows) => groupStaleWaits(rows, now()))),
    failoverLine: () => failoverStatusLine(db, config.failoverCaps, now(), config.tz),
    runtimeLine: () => (config.runtimeSettings ? runtimeDigestLine() : undefined),
    capabilityLine: () => weeklyCapabilityLine(weeklyCapabilityReport(db, capabilityFingerprint(capabilityConfig), now())),
    // Without the minter token the brief omits the self-deploy lines.
    selfDeploys: listOwnSelfDeploys,
    ticketState: (id: string) => leonWorkbench.getTicketState(id),
    // BULLPEN-267: the brief's "Where work waits" reads the scoreboard's history (one source for both).
    flow: async () => (await history.current())?.flow,
  };
  // The self-audit: a separate read-only query (never Leon's conversation) that files a proposal document.
  const audit = createAuditRunner({
    db,
    redactor,
    tz: config.tz,
    now,
    pacer,
    activeRuns: () => supervisor.activeRuns().length,
    phase: config.factoryPhase,
    audit: (scope, usage) => runAudit({
      query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'audit' } }),
      db,
      redactor,
      workbench: workbenchFor(AUDIT_AGENT),
      transcriptsDir,
      memory: createMemoryReader({ memory: leonMemory, projects: config.projects }),
      now,
    }, scope, usage),
  });
  // BULLPEN-129: the nightly blind comparison of shadowed Leon turns (the job exists only while shadow mode is on).
  const shadowJudge = createShadowJudgeRunner({
    db,
    pacer,
    activeRuns: () => supervisor.activeRuns().length,
    judge: () => judgePendingTurns({ query: meteredQuery(query, db, redactor, 'shadow_judge', usageRows), db, redactor, cwd: config.dataDir, env: () => startupEnv }),
  });
  // Leon's blog (opt-in): a separate read-only drafting query; nothing is published without Kevin's /publish.
  const blogRunners: Partial<Record<JobKind, JobRunner>> = config.blogSchedule === undefined ? {} : {
    blog: createBlogRunner({
      db,
      redactor,
      pacer,
      activeRuns: () => supervisor.activeRuns().length,
      draft: () => runBlogDraft({
        query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'blog' } }),
        db,
        redactor,
        workbench: workbenchFor(BLOG_AGENT),
        notifier,
        transcriptsDir,
        memory: createMemoryReader({ memory: leonMemory, projects: config.projects }),
        privateTerms: config.blogPrivateTerms,
        now,
      }),
    }),
  };
  // Tess's triage: a separate text-only query per ticket on a cheap model; code validates and applies.
  const triageWorkbench = workbenchFor(TRIAGE_AGENT);
  const triage = createTriageRunner({
    db,
    redactor,
    pacer,
    activeRuns: () => supervisor.activeRuns().length,
    sweepOnly: () => sweepOnly({ db, redactor, workbench: triageWorkbench, capability: capabilityConfig, now }),
    triage: () => whileActive(triageActivity, () => runTriage({
      db,
      redactor,
      workbench: triageWorkbench,
      authCutover,
      capability: capabilityConfig,
      lowUrgencyProjects: config.projects.filter((project) => project.kind === 'docs').map((project) => project.workbenchProject),
      protectedProjects: config.projects.filter(isProtectedProject).map((project) => project.workbenchProject),
      readingListProjects: config.projects.filter((project) => project.readingList === true).map((project) => project.workbenchProject),
      mayContinue: async () => (await pacer.admit({ priority: TRIAGE_PRIORITY, activeRuns: supervisor.activeRuns().length })).allow,
      decide: (prompt) => runTriageQuery({ query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'triage' } }) }, prompt),
      repoDocs: createRepoDocsReader({
        exec: createCoordExec(config.coordUser),
        dataDir: config.dataDir,
        projects: config.projects,
        isRepoBusy: (name) => supervisor.activeRuns().some((run) => run.project === name),
      }),
    })),
  });
  // Only the canary is ever written (vault policy INFRA-55); Keg runs use minted credentials (INFRA-57).
  const fileRotationTicket = async (ticket: RotationTicket): Promise<string> => {
    const projectId = config.projects.find((project) => project.name === SELF_DEPLOY_SERVICE)?.workbenchProject ?? SELF_DEPLOY_SERVICE;
    const filed = await leonWorkbench.createTicket({ ...ticket, projectId, status: 'ready' });
    return filed.id;
  };
  const rotation = createRotationRunner({ db, redactor, tz: config.tz, now, secrets, writes: config.rotationWrites, notifier, policies, fileTicket: fileRotationTicket });
  // BULLPEN-212: scheduled clean-ups, one module each in src/housekeeping/tasks; the first run of each asks Kevin.
  const housekeeper = new Housekeeper({
    tasks: housekeepingTasks,
    context: {
      db, redactor, now, fetch: deps.fetch, projects: () => config.projects, host: supervisor,
      githubToken: (project) => getSecret(githubTokenSecretOf(project)),
    },
    notifier,
    autonomyAllowed: () => getDirective(db, DIRECTIVE_ZERO)?.active === true,
  });
  const scheduler = new Scheduler({
    db,
    redactor,
    tz: config.tz,
    now,
    runners: {
      heartbeat: withOfficePush(heartbeat.heartbeat),
      overnight_kickoff: withOfficePush(heartbeat.overnightKickoff),
      brief: createBriefRunner(briefDeps),
      digest: createDigestRunner(briefDeps),
      rotation,
      prompt: createPromptRunner({ leon, notifier, db }),
      audit,
      shadow_judge: shadowJudge,
      triage,
      boardroom_asks: createBoardroomAskRunner({ db, redactor, asks: approveAsks, notifier, now }),
      housekeeping: (job) => housekeeper.runJob(job.name),
      ...blogRunners,
    },
  });

  // Kevin's /approve, /revoke, /urgent and /publish are answered by Bullpen and never reach Leon; anything else is a Leon turn.
  // While BULLPEN_BLOG_PUBLISH_URL is unset, /publish only records Kevin's approval.
  const blogPublishUrl = config.blogPublishUrl;
  const publishBlogPost: BlogPublisher | undefined = blogPublishUrl === undefined ? undefined : (id) => publishApproved({
    db,
    redactor,
    privateTerms: config.blogPrivateTerms,
    baseUrl: blogPublishUrl,
    fetch: deps.fetch,
    getSecret,
    now,
  }, id);
  // BULLPEN-39: "typing…" in Kevin's chat while Leon works on his message; failures are logged, never block the reply.
  const typing = createTypingIndicator({
    sendTyping: async (signal) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      await late.telegram.sendTyping(signal);
    },
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'telegram_typing', message } }),
  });
  // BULLPEN-66: Kevin's answer to a ticket question is recorded and, if it resolves the blocker, moves the ticket to Ready, in code.
  const ticketAnswers = createTicketAnswerHandler({
    db, redactor, projects: config.projects, workbench: leonWorkbench, now,
  });
  // Kevin's tap on a Tess question: Kevin-authority Workbench writes made in code, never a Leon turn.
  const handleTriageTap = createTriageTapHandler({
    db, redactor, workbench: triageWorkbench, notifier,
    // BULLPEN-198: "Start now" starts the approved ticket in code, never through a Leon turn.
    startNow: (ticket) => startApprovedTicket({
      projects: config.projects,
      candidates: (project) => readyCandidates({ db, projects: config.projects, runLimits: config.runLimits, workbench: leonWorkbench, supervisor, pacer, hasKegToken: hasDispatchKegToken, now, selfTrustedCreators: config.selfTrustedCreators, authCutover, ticketStarts, trustedStarts: config.trustedStarts }, [project]),
      supervisor,
    }, ticket),
  });
  // BULLPEN-421: Kevin's typed yes to the one start question he has on screen is his "Start now" tap on it.
  const typedStart = createTypedStartHandler({ db, now, tap: handleTriageTap, notify: (notice) => notifier.notify(notice) });
  const routeMessage = createOwnerMessageRouter({ db, redactor, leon, notifier, leonNoticesIn: leonNotify.noticesIn, publishBlogPost, holds: { tz: config.tz, now, lookupTicket: workbenchTicketLookup(leonWorkbench) }, web: { publicUrl: config.publicUrl, now }, failover: { caps: config.failoverCaps, tz: config.tz, now }, liveOverrides: { limits: config.runLimits, tz: config.tz, now }, typing, ticketAnswers, typedStart, ...(releaseJob === undefined ? {} : { releaseNow: (request) => releaseJob.requestNow(request) }) });

  // BULLPEN-95: links, pictures and forwarded messages are filed in code; only the rest reaches the router and Leon.
  const capture = createCaptureHandler({
    isProtected: isProtectedProject,
    db,
    redactor,
    projects: config.projects,
    workbench: leonWorkbench,
    attach: createWorkbenchArtifactUploader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    download: async (fileId, maxBytes) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      return late.telegram.downloadFile(fileId, maxBytes);
    },
    notify: (notice) => notifier.notify(notice),
  });
  // BULLPEN-179: one small model routes each message Kevin sends a prototype's bot or a project topic: answer, status,
  // file a change or confirm first. Paced like Kevin's own work (not the daytime one-coordinator limit: no run starts).
  const routeToAction = createMessageRouter({
    db,
    redactor,
    now,
    query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'router' } }),
    admit: async () => (await pacer.admit({ priority: ROUTER_PRIORITY, activeRuns: supervisor.activeRuns().length, skipConcurrency: true })).allow,
  });
  const factsDeps = {
    db,
    workbench: leonWorkbench,
    prototype: async (name: string) => (await prototypeKeg.list()).items.find((item) => item.name === name),
    repoDocs: createRepoDocsReader({
      exec: createCoordExec(config.coordUser),
      dataDir: config.dataDir,
      projects: config.projects,
      isRepoBusy: (name) => supervisor.activeRuns().some((run) => run.project === name),
    }),
  };
  // A topic names its project; a prototype bot names its prototype (never matched against project names).
  const factsFor = async (match: (project: ProjectConfig) => boolean): Promise<string[]> => {
    const project = config.projects.find(match);
    return project === undefined ? [] : routerFacts(factsDeps, project);
  };
  // BULLPEN-122: Kevin's messages in Leon's project group: a reply to a topic question answers it, other messages in a
  // project topic go to the message router (BULLPEN-179), and General is the normal conversation.
  const routeGroup = createGroupRouter({
    db,
    redactor,
    now,
    projects: () => config.projects,
    notify: (notice) => notifier.notify(notice),
    ticketAnswers,
    // Filing from a topic is a capture: with captures off, there is none (the message is a normal conversation).
    ...(config.capture ? { fileInProject: createTopicRouting({ db, redactor, now, route: routeToAction, facts: (name) => factsFor((project) => project.name === name), capture, notify: (notice) => notifier.notify(notice) }) } : {}),
    route: routeMessage,
  });
  const routeInbound = async (message: OwnerMessage): Promise<void> => {
    if (message.group !== undefined) return routeGroup(message);
    if (config.capture && (await capture.message(message))) return;
    await routeMessage(message);
  };
  // BULLPEN-220: an Approve button on a Boardroom Ask approves that Ask version, as Kevin, in Workbench.
  const approveTap = async (data: string): Promise<string | undefined> =>
    approveAsks === undefined ? undefined : approveTapReply({ asks: approveAsks, ownerTelegramId: config.telegramOwnerId }, data);
  const handleGroupTap = createGroupTapHandler({
    db,
    redactor,
    notify: (notice) => notifier.notify(notice),
    ticketAnswers,
    captureTap: async (data) => (isCaptureTap(data) ? (await capture.tap(data), true) : false),
    approveTap,
  });

  // R14: one message at a time, in order; onMessage returns at once so polling never stalls.
  let turns: Promise<void> = Promise.resolve();
  const enqueueTurn = (stage: string, run: () => Promise<void>, onSettled?: () => void): void => {
    turns = turns.then(async () => {
      try {
        await run();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage, message: reason } });
      }
      try {
        onSettled?.();
      } catch (error) {
        reportSafely(loopCrash(`${stage}_settle`), error);
      }
    });
  };
  const enqueueMessage = (message: OwnerMessage, onSettled?: () => void): void => {
    enqueueTurn('telegram_turn', () => routeInbound(message), onSettled);
  };
  const inbound = createInboundLedger({ db, redactor, now });
  const enqueueTriageTap = (tap: TriageTap): void => {
    turns = turns.then(() => handleTriageTap(tap));
  };
  const enqueueCapture = (stage: string, work: () => Promise<void>): void => {
    turns = turns.then(async () => {
      try {
        await work();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage, message: reason } });
      }
    });
  };
  const handleSeriesTap = createSeriesTapHandler({
    db,
    redactor,
    notifier,
    deliver: (text, messageId, askTap) => enqueueMessage({ text, messageId, askTap }),
  });
  const botPhotoDeps: BotPhotoDeps = {
    db,
    downloadFile: async (fileId, maxBytes) => telegram.downloadFile(fileId, maxBytes),
    setProfilePhoto: async (photo) => telegram.setProfilePhoto(photo),
    setChatPhoto: async (chatId, photo) => telegram.setChatPhoto(chatId, photo),
    reply: async (text) => { await notifier.notify({ kind: 'command_reply', text }); },
  };
  let housekeepingTap: Promise<void> = Promise.resolve();
  const telegram = createTelegram({
    token: telegramToken,
    ownerId: config.telegramOwnerId,
    fetch: deps.fetch,
    ...answerEachOnce(inbound, {
      message: (message, settle) => {
        // BULLPEN-174: Kevin writing in his own chat answers an open queued question that has no buttons.
        if (message.group === undefined) notifier.kevinWrote();
        enqueueMessage(message, settle);
      },
      // Queued with the messages, so a voice message keeps its place in the conversation.
      voice: (voice, settle) => enqueueTurn('voice_turn', () => handleVoice(voice), settle),
    }),
    onPhoto: async (photo) => {
      // BULLPEN-124: a photo captioned /botphoto or /groupphoto sets Leon's or the group's picture; any other is a capture.
      if (isBotPhotoCommand(photo)) enqueueCapture('bot_photo', () => setPhotoFromCommand(botPhotoDeps, photo));
      else enqueueCapture('capture_photo', () => capture.photo(photo));
    },
    // A tap on an ask_kevin option becomes Kevin's answer to that question (never an owner command). A tap on
    // Bullpen's own Approve button is Kevin's /approve <id>.
    onButton: async (tap) => {
      const group = tap.group;
      if (group !== undefined) {
        enqueueCapture('telegram_group_tap', () => handleGroupTap(tap, group));
        return;
      }
      // Asks posted here before BULLPEN-221 moved them to the Boardroom topic keep a working button.
      const askReply = await approveTap(tap.data);
      if (askReply !== undefined) {
        await notifier.notify({ kind: 'command_reply', text: askReply });
        return;
      }
      // BULLPEN-183: a question series steps in code (the message edits to the next question); Leon hears once it is done.
      if (await handleSeriesTap(tap.data, tap.messageId)) return;
      // BULLPEN-100: a tapped message is answered: it is never edited after this.
      notifier.markAnswered(tap.messageId);
      // BULLPEN-174: Ready and Notices on the decision queue's summary are code: the next item, never a Leon turn.
      if (await notifier.queueTap(tap.data, tap.messageId)) return;
      const triageTap = parseTriageTap(tap.data);
      if (triageTap !== undefined) {
        enqueueTriageTap(triageTap);
        return;
      }
      // BULLPEN-127: an Undo button is code, not a message to Leon: it reverses one recorded step and says so.
      if (isUndoTap(tap.data)) {
        const reply = handleUndoTap(db, redactor, tap.data, now());
        if (reply !== undefined) await notifier.notify({ kind: 'command_reply', text: reply });
        return;
      }
      // BULLPEN-212: Kevin's answer to a housekeeping list. Deleting can take minutes, so his messages do not wait for it.
      if (isHousekeepingTap(tap.data)) {
        housekeepingTap = Promise.all([housekeepingTap, housekeeper.tap(tap.data).catch(loopCrash('housekeeping_tap'))]).then(() => undefined);
        return;
      }
      if (isCaptureTap(tap.data)) {
        enqueueCapture('capture_tap', () => capture.tap(tap.data));
        return;
      }
      const text = buttonTapText(db, tap.data);
      if (text === undefined) {
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'telegram_button', message: 'unknown button' } });
        return;
      }
      // BULLPEN-53: a second tap on a question already tapped or answered is a no-op (no second Leon turn).
      if (recordAskTap(db, redactor, tap.data) === 'repeat') return;
      // BULLPEN-149: Kevin's tap on an offer's "Start despite limit" button is his override for exactly the offered tickets.
      if (config.usageOverride) grantOverrideOnTap(db, redactor, tap.data);
      const askTap = parseAskTap(tap.data);
      enqueueMessage(askTap === undefined ? { text, messageId: tap.messageId } : { text, messageId: tap.messageId, askTap });
    },
    log: (event) => appendEvent(db, redactor, event),
  });
  late.telegram = telegram;
  const handleVoice = createVoiceHandler({
    download: (fileId, maxBytes) => telegram.downloadFile(fileId, maxBytes),
    sttUrl: config.sttUrl,
    fetch: deps.fetch,
    notify: (notice) => notifier.notify(notice),
    route: routeInbound,
    logFailure: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'voice', message } }),
  });

  // The web read API and live event stream (BULLPEN-6): data Bullpen already holds, redacted again before sending.
  const eventStream = new EventStream({ db, redactor });
  const ticketStatuses = createTicketStatusCache((id) => leonWorkbench.getTicketState(id), now, (error) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'web_ticket_status', message: error instanceof Error ? error.message : String(error) } }));
  const webApi = new ApiRouter({
    db,
    redactor,
    now,
    activeRuns: () => supervisor.activeRuns(),
    usage: () => pacer.status(),
    apiCredit: () => tierSpend(db, config.failoverCaps, 'anthropic', now(), config.tz),
    liveSettings: () => liveOverrideStatus(db, { limits: config.runLimits, tz: config.tz, now }),
    // The services the heartbeat checks: one health key per project with a health_url.
    serviceKeys: [...healthUrlByService.keys()],
    tz: config.tz,
    ticketStatus: (ticket) => ticketStatuses.statusOf(ticket),
    history: () => history.read(),
    capabilityFingerprint: () => capabilityFingerprint(capabilityConfig),
  });
  const webSite = loadStaticSite(defaultSiteDir(), config.publicUrl);
  if (webSite.index === undefined) {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'web_static', message: 'dist/web has no index.html: the web UI is not built' } });
  }
  const botkitReplies = {
    db,
    redactor,
    workbench: leonWorkbench,
    // Keeping only matters once stale prototypes are asked about (a later ticket), so Keg is told nothing.
    keep: async () => {},
    drop: async (name: string) => {
      await prototypeKeg.drop(name);
      // Out of the project list now, not at the next sync: nothing more starts for it.
      const index = config.projects.findIndex((project) => project.prototype === name);
      if (index !== -1) config.projects.splice(index, 1);
    },
    now: () => new Date(),
    ownerId: config.telegramOwnerId,
    route: routeToAction,
    facts: (prototype: { name: string }) => factsFor((project) => project.prototype === prototype.name),
  };
  const server = createHealthServer({
    botkit: {
      db,
      redactor,
      now: () => new Date(),
      replies: botkitReplies,
      token: () => readBotkitToken({ db, redactor, getSecret, now: () => Date.now() }),
    },
    isDbOk: () => isDbOk(db),
    githubCredential: () => credentialProbe.state(),
    lastPollOkAt: () => telegram.lastPollOkAt(),
    lastSchedulerTickAt: () => scheduler.lastTickAt(),
    jobReports: () => jobReports(db),
    startedAt: STARTED_AT,
    now: () => Date.now(),
    // BULLPEN-89: Bullpen's own coordinators are dropped; other containers reach only botkit's routes.
    allowConnection: createConnectionGuard(config.trustedProxies, networkInterfaces),
    // The built web UI (BULLPEN-14), read once from dist/web at startup.
    web: { publicOrigin: config.publicUrl, allowClient: createClientGate(config.webClientNets, config.trustedProxies), proxyWatch: createProxyWatch({ trustedProxies: config.trustedProxies, interfaces: networkInterfaces, now: () => new Date(), record: (event) => appendEvent(db, redactor, event) }), auth: { db, now: () => new Date() }, api: webApi, stream: eventStream, site: webSite },
  });
  const resourceGuard = buildResourceGuard(config, supervisor, (event) => appendEvent(db, redactor, event));
  const abort = new AbortController();
  // BULLPEN-73: each loop runs under its own controller too, so the self-check can restart one that stalled.
  const loopCrash = (stage: string) => (error: unknown): void => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage, message: error instanceof Error ? error.message : String(error) } });
  };
  const polling = new RestartableLoop((signal) => telegram.run(signal), abort.signal, loopCrash('telegram_loop'));
  const scheduling = new RestartableLoop((signal) => scheduler.run(signal), abort.signal, loopCrash('scheduler_loop'));
  // BULLPEN-55: notices Telegram refused after its retries are resent every minute until delivered.
  let resending: Promise<void> = Promise.resolve();
  let staleAsks: Promise<void> = Promise.resolve();
  let outageRetries: Promise<void> = Promise.resolve();
  let shuttingDown: Promise<void> | undefined;
  const healer = buildHealer({
    config,
    db,
    record: (event) => appendEvent(db, redactor, event),
    notify: async (text, ref) => {
      await notifier.notify({ kind: 'exception', message: 'healer.gave_up', text, ref });
    },
    supervisor,
    guard: resourceGuard,
    workbench: leonWorkbench,
    memoryUsage: () => cgroupMemoryUsage(),
    diskUsage: () => diskUsage(config.dataDir),
    loops: [
      { name: 'Telegram polling', lastOkAt: () => telegram.lastPollOkAt(), lastFailure: () => telegram.lastPollFailure(), restart: () => polling.restart() },
      { name: 'scheduler', lastOkAt: () => scheduler.lastTickAt(), restart: () => scheduling.restart() },
    ],
    exit: () => {
      void app.shutdown().finally(() => process.exit(HEALING_EXIT_CODE));
    },
    transcriptsDir,
    startedAt: STARTED_AT,
    now: () => Date.now(),
    reachable: (url) => httpReachable(url, deps.fetch),
  });
  late.healer = healer;

  const readAdminKey = async (): Promise<string | undefined> => {
    try {
      return await getSecret('anthropic-admin-key');
    } catch (error) {
      if (error instanceof SecretError && error.code === 'vault_secret_missing') return undefined;
      throw error;
    }
  };
  const spendCheckDeps = { db, redactor, getAdminKey: readAdminKey, apiKeyId: config.apiCreditKeyId, fetch: deps.fetch, now: () => new Date() };
  let apiSpendCheck: Promise<void> = Promise.resolve();
  const reportInterruptedMessages = async (): Promise<void> => {
    try {
      await inbound.reportInterrupted((notice) => notifier.notify(notice));
    } catch (error) {
      loopCrash('interrupted_messages')(error);
    }
  };
  const app: App = {
    async start() {
      await supervisor.reconcileOnStartup();
      // BULLPEN-199: the ticket a lifecycle switch was decided on goes back to Ready once (never blocks start on failure).
      await requeueCodeLifecycleTickets({ db, redactor, projects: config.projects, isProtected: isProtectedProject, isHumanOnly: isHumanOnlyTicket, workbench: leonWorkbench, now: () => new Date() });
      scheduling.start();
      releaseJob?.resumeRequest();
      // After a deploy with no proven canary write: one delayed rotation run (never blocks start).
      scheduleFirstCanaryRotation({ db, redactor, writes: config.rotationWrites, signal: abort.signal, runJob: () => scheduler.runNow(ROTATION_JOB_NAME) });
      void reportInterruptedMessages();
      polling.start();
      resending = runPendingResend(notifier, abort.signal, loopCrash('notice_resend'));
      // BULLPEN-100: unanswered ticket questions whose ticket moved on are edited in place.
      staleAsks = runStaleAskSweep({ db, redactor, notifier, ticketState: (id) => leonWorkbench.getTicketState(id), now: () => new Date() }, abort.signal, loopCrash('stale_ask'));
      // BULLPEN-193: a run that failed only because GitHub or the vault was down goes back to Ready once it answers.
      const healthUrl = (service: OutageService): string => (service === 'GitHub' ? 'https://github.com/' : new URL('/v1/sys/health', config.baoAddr).href);
      outageRetries = runOutageRetrySweep({ db, redactor, now: () => new Date(), healthy: (service) => httpReachable(healthUrl(service), deps.fetch), workbench: leonWorkbench, isProtectedTicket: (ticket) => protectedProjectOfTicket(ticket, config.projects) !== undefined }, abort.signal, loopCrash('outage_retry'));
      await listen(server, deps.port);
      // Keg checks for runs awaiting a self-deploy start only now, so they never hold up /healthz.
      supervisor.startBackgroundChecks();
      // Prototypes: read Keg's list now and every minute (never holds up /healthz).
      runPrototypeSync(prototypeSync, abort.signal, loopCrash('prototype_sync'));
      if (config.credentialProbe) void runCredentialProbe(credentialProbe, abort.signal, loopCrash('credential_probe'));
      // BULLPEN-172: daily ledger-vs-Anthropic check, only with the admin key and key id set up.
      apiSpendCheck = runApiSpendCheck(spendCheckDeps, sleepUnref, abort.signal, loopCrash('api_spend_check'));
      // BULLPEN-70: memory cap and per-command time limit for coordinator commands.
      resourceGuard.start();
      // BULLPEN-73: the self-check, every minute (off with BULLPEN_HEALING=off).
      healer?.start();
      // BULLPEN-260: a world feed update left pending (or backing off) before a restart is sent now, not at the next run end.
      void worldPush?.();
    },
    shutdown() {
      shuttingDown ??= shutdownOnce();
      return shuttingDown;
    },
  };
  // Once only: a self-check exit and a SIGTERM may both ask.
  const shutdownOnce = async (): Promise<void> => {
    // Stops Telegram polling and the scheduler (no new job starts) before coordinators are stopped.
    abort.abort();
    await waitAtMost(healer?.stop() ?? Promise.resolve(), SHUTDOWN_WAIT_MS);
    await Promise.all(supervisor.activeRuns().map((run) => supervisor.stop(run.runId, SHUTDOWN_REASON)));
    await waitAtMost(Promise.all([polling.settled(), turns, scheduling.settled(), resending, staleAsks, outageRetries, apiSpendCheck, housekeepingTap]), SHUTDOWN_WAIT_MS);
    // Stops the stream's poll loop and drops its clients before the server closes and the DB is closed.
    eventStream.close();
    await closeServer(server);
    await waitAtMost(supervisor.stopBackgroundChecks(), SHUTDOWN_WAIT_MS);
    await waitAtMost(resourceGuard.stop(), SHUTDOWN_WAIT_MS);
    pushWatchAbort.abort();
    await waitAtMost(Promise.all([...pushWatches]), SHUTDOWN_WAIT_MS);
    if (releaseJob !== undefined) await waitAtMost(releaseJob.stop(), SHUTDOWN_WAIT_MS);
    db.close();
  };
  return app;
}

/**
 * BULLPEN-73: a long-running loop (`run(signal)` until aborted) that can be restarted: the current run is aborted and a
 * fresh one started. Every run also stops when the app's own signal aborts (shutdown).
 */
export class RestartableLoop {
  private controller: AbortController | undefined;
  private current: Promise<void> | undefined;
  private restarting = false;
  private readonly runs = new Set<Promise<void>>();

  constructor(
    private readonly run: (signal: AbortSignal) => Promise<void>,
    private readonly appSignal: AbortSignal,
    /** Called when a run rejects (a crashed loop), so the cause is recorded. */
    private readonly onCrash: (error: unknown) => void = () => undefined,
  ) {}

  start(): void {
    if (this.appSignal.aborted) return;
    const controller = new AbortController();
    this.controller = controller;
    const running: Promise<void> = this.run(AbortSignal.any([this.appSignal, controller.signal]))
      .catch((error: unknown) => {
        try {
          this.onCrash(error);
        } catch {
          // Recording the crash must not throw (the DB may be closed at shutdown).
        }
      })
      .finally(() => this.runs.delete(running));
    this.runs.add(running);
    this.current = running;
  }

  /**
   * Aborts the current run and starts a fresh one only once the old one has ended, so two runs never overlap (no
   * duplicate update handling or job runs). A run that ignores the abort is never replaced: the loop then stays stalled
   * and the self-check moves on to its next fix.
   */
  restart(): void {
    if (this.restarting) return;
    const old = this.current;
    this.controller?.abort();
    if (old === undefined) {
      this.start();
      return;
    }
    this.restarting = true;
    void old.finally(() => {
      this.restarting = false;
      this.start();
    });
  }

  /** Resolves when every run started so far has ended. */
  async settled(): Promise<void> {
    await Promise.all([...this.runs]);
  }
}

/**
 * BULLPEN-70: the resource guard over every run's `claude` process tree and orphaned coordinator processes. The
 * `[bullpen]` line is written as the stopped command's own user (coord or guarded), never as Bullpen's root; a
 * process of any other uid is stopped without a line. Without isolation (local dev) it is written as Bullpen's user.
 */
function buildResourceGuard(config: AppConfig, supervisor: Supervisor, record: (event: NewEvent) => void): ResourceGuard {
  const users = [config.coordUser, config.guardedCoordUser, config.prototypeCoordUser].filter((user): user is CoordUser => user !== undefined);
  const execs = new Map(users.map((user) => [user.uid, createCoordExec(user)]));
  // Unisolated local dev only, and never as root: then the line is skipped (notified=false).
  const ownExec = config.coordUser === undefined && process.getuid?.() !== 0 ? createCoordExec(undefined) : undefined;
  return new ResourceGuard({
    proc: realProcSource,
    limits: async () => {
      const limit = await containerMemoryLimit();
      const cap = memoryCapBytes(config.coordMemoryCapMiB, limit.bytes);
      const explicit = config.coordMemoryCapMiB !== undefined && cap === config.coordMemoryCapMiB * 1024 * 1024;
      return { memoryCapBytes: cap, commandMaxMs: config.commandMaxMinutes * 60_000, memorySource: explicit ? 'explicit' : limit.source };
    },
    roots: () => supervisor.commandRoots(),
    coordUids: users.map((user) => user.uid),
    selfPid: process.pid,
    notify: async (pid, uid, message) => {
      const exec = execs.get(uid) ?? ownExec;
      // Never written as root: the event then records notified=false.
      if (exec === undefined) throw new Error(`no coordinator user for uid ${uid}`);
      const result = await exec(notifyCommand(pid, message), '/');
      if (result.code !== 0) throw new Error(result.stderr || result.spawnError || 'notify failed');
    },
    record,
  });
}
