import { statSync } from 'node:fs';
import { createSeriesTapHandler } from './messaging/ask-series.js';
import { beckwithNamesOf } from './coordinator/reporter/beckwith-projects.js';
import { leonSystemPrompt } from './leon/persona.js';
import { handleUndoTap, isUndoTap } from './act-undo.js';
import { judgePendingTurns, createShadowJudgeRunner } from './shadow/judge.js';
import { createShadow } from './shadow/runner.js';
import { isShadowOn, SHADOW_PRIORITY } from './shadow/settings.js';
import { createVoiceHandler } from './voice.js';
import { createCaptureHandler, isCaptureTap } from './capture.js';
import { createOwnerMessageRecords } from './owner-message.js';
import { createWorkbenchArtifactUploader } from './clients/workbench-artifacts.js';
import { currentWaitRows, groupStaleWaits } from './stale-waits.js';
import { readStuckWork } from './stuck-work.js';
import { createKegPrototypesClient } from './clients/keg-prototypes.js';
import { createTicketEventReader } from './clients/workbench-events.js';
import { createWorkbenchProjectSaver } from './clients/workbench-projects.js';
import { runPrototypeSync, syncPrototypes } from './prototypes/sync.js';
import { syncWorkbenchProjects } from './auto-projects/sync.js';
import { createBotkitTokenReader } from './web/botkit-token.js';
import { Housekeeper, isHousekeepingTap } from './housekeeping/housekeeper.js';
import { loadTasks } from './housekeeping/load.js';
import { liveOverrideStatus } from './live-override-command.js';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createDocumentDigest } from './documents/digest.js';
import { PROPOSAL_AGENT } from './coordinator/repo-proposal.js';
import { createAuditRunner, runAudit } from './audit/agent.js';
import { complexityReport } from './reports/complexity.js';
import { patternsReport } from './reports/patterns.js';
import { tokenReport } from './reports/tokens.js';
import { createReportRunner } from './reports/weekly.js';
import { latestAuditLine, learnedChangedLine } from './audit/report.js';
import { ensureTranscriptsDir, pruneTranscripts, transcriptsDirFor } from './audit/transcripts.js';
import { createBlogRunner, runBlogDraft } from './blog/draft.js';
import { publishApproved } from './blog/publish.js';
import { createKegClient, createKegMinterClient, createKegRequester } from './clients/keg.js';
import { createKegTicketStartsClient } from './clients/keg-ticket-starts.js';
import { createGitHubPullOpener, createGitHubPullReader, githubDeploymentProblem, githubUiSmokeProof, repoSlugOf } from './clients/github-pulls.js';
import { recordingOwnVersions } from './store/ticket-versions.js';
import { createWorkbenchAskClient, createWorkbenchQuestionCheckClient, createWorkbenchQuestionClient, createWorkbenchAuditWriter, createWorkbenchDocumentReader, createWorkbenchDocumentUpdater, createWorkbenchLiveRecorder, createWorkbenchOkrPoster, createWorkbenchAuthInfoReader, createWorkbenchClient, createWorkbenchSpendReader, createWorkbenchLabelReader, createWorkbenchMetaReader, createWorkbenchFollowUps, createWorkbenchHistoryReader, createWorkbenchEventReader, createWorkbenchRunReporter, createWorkbenchUsageRowPoster, createWorkbenchPreflightPoster, WorkbenchError } from './clients/workbench.js';
import { createAuthCutoverSource, sqliteAuthCutoverStore } from './creator-auth.js';
import { loadWorkbenchToken, readReleaseToken } from './workbench-token.js';
import { HistorySource } from './history/source.js';
import { logWebError } from './web/log-error.js';
import type { WorkbenchClient } from './clients/workbench.js';
import { githubTokenSecretOf, hasGuardedPush, healthServiceKey, kegServicesOf, PUSH_HEALTH_KEY_PREFIX, DEFAULT_GITHUB_TOKEN_SECRET, slotUidsFrom } from './config.js';
import { isBarredFromRedeploy, isHumanOnlyTicket, isProtectedProject, protectedProjectOfTicket, refuseUntrustedSelfTicket, SELF_PROJECT, refuseHeldProject } from './dispatch-authority.js';
import type { AppConfig, CoordUser, ProjectConfig } from './config.js';
import { spawnClaudeFromPath } from './coordinator/attempt.js';
import { createReleasedCommit } from './coordinator/reporter/released-commit.js';
import { createContainerHost } from './coordinator/reporter/intake-listener.js';
import { createCoordExec } from './coordinator/coord-exec.js';
import { LiveCheckGate } from './coordinator/live-check.js';
import { createChromiumScreenshot, screenshotDepsWhen } from './coordinator/live-screenshot.js';
import { createGitRunner } from './coordinator/git.js';
import type { GitRunnerOptions } from './coordinator/git.js';
import { Supervisor } from './coordinator/supervisor.js';
import { containerMemoryLimit, memoryCapBytes, notifyCommand, realProcSource, ResourceGuard, type GuardRoot } from './coordinator/resource-guard.js';
import { CommandGate, commandGateMaxWaitMs } from './coordinator/command-gate.js';
import { startCommandGateServer } from './coordinator/command-gate-server.js';
import type { CommandGateServer } from './coordinator/command-gate-server.js';
import { getDirective, seedDirectiveZero } from './directives.js';
import { buildHealer } from './healing/build.js';
import type { Healer } from './healing/healer.js';
import { cgroupMemoryUsage, diskUsage, httpReachable } from './healing/probes.js';
import { errorMessage } from './errors.js';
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
import { LEON_ACTOR } from './leon/tool-kit.js';
import { endLostToolCalls } from './store/tool-calls.js';
import { createLeonNotify } from './leon/turn-notices.js';
import { startApprovedTicket, startNowCandidates } from './triage/start-now.js';
import { inactiveWorkbenchProjects, refuseHandoff } from './scheduler/auto-dispatch.js';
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
import { dependencyHealth } from './dependencies/health.js';
import { dependencyProbes, runDependencyMonitor } from './dependencies/monitor.js';
import { runOutageRetrySweep } from './outage-retry.js';
import { runDeployRetrySweep } from './coordinator/deploy-retry.js';
import type { OutageService } from './outage-retry.js';
import type { Notifier } from './messaging/notifier.js';
import { overflowCapHandler } from './messaging/notice-text.js';
import { createEssentialOverflow } from './usage/essential-overflow.js';
import type { EssentialOverflow } from './usage/essential-overflow.js';
import { failoverStatusLine, tierSpend } from './usage/failover.js';
import { ActivityFlag, whileActive } from './office/activity.js';
import { buildOfficeSnapshot } from './office/snapshot-build.js';
import { createSnapshotPusher, pushAfterJob } from './office/snapshot-push.js';
import { createWorldDetailsPusher } from './office/world-details-push.js';
import { createWorldFeedPusher, worldFeedOutages } from './office/world-feed-push.js';
import type { SnapshotPusher } from './office/snapshot-push.js';
import type { BlogPublisher } from './owner-commands.js';
import { createOwnerMessageRouter } from './owner-router.js';
import { workbenchTicketLookup } from './hold-command.js';
import { scheduleFirstCanaryRotation } from './rotation/first-run.js';
import { secretPolicies } from './rotation/policy.js';
import { createRotationRunner, createSecretsDue } from './rotation/rotate.js';
import type { RotationTicket } from './rotation/rotate.js';
import { createOkrReporter } from './scheduler/okr-reports.js';
import { createHeartbeatRunners } from './scheduler/heartbeat.js';
import { createForeignClaimsReader } from './leon/foreign-claims.js';
import { createWorkbenchPoll, WORKBENCH_POLL_MS } from './scheduler/workbench-poll.js';
import { createReleaseJob, releaseProjectActive } from './release/create.js';
import { createReviewerAttester } from './selfdeploy/reviewer-attestation.js';
import type { ReleaseJob } from './release/job.js';
import { checkPushDeploy } from './scheduler/push-health.js';
import type { ProbeOutcome } from './scheduler/push-health.js';
import type { HeartbeatRunners } from './scheduler/heartbeat.js';
import { createInterruptedJobNotice } from './scheduler/interrupted-job.js';
import { createJobAgenda } from './scheduler/job-agenda.js';
import { createPromptRunner } from './scheduler/prompt-runner.js';
import { areStartsPaused } from './usage/live-limits.js';
import { createChatgptRunner } from './leftover/runner.js';
import { Scheduler } from './scheduler/scheduler.js';
import type { JobRunner } from './scheduler/scheduler.js';
import { checkSecretShape, GITHUB_CLASSIC_PREFIX, GITHUB_FINE_GRAINED_PREFIX, OAUTH_TOKEN_PREFIX } from './secret-shape.js';
import { createKegTokenResolver, missingKegServices } from './keg-token-presence.js';
import { getSelfDeploy, SELF_DEPLOY_SERVICE, runningCommit, recordedLiveCommit } from './selfdeploy/submit.js';
import { runApiSpendCheck } from './usage/api-spend-loop.js';
import { reconcileUnreportedOverflowCharges } from './usage/overflow-reconcile.js';
import { SecretError, createSecretReader } from './secrets.js';
import type { SecretName } from './secrets.js';
import { DB_FILE_NAME, openDatabase } from './store/db.js';
import { createTracer } from './trace/spans.js';
import { applyCodeLifecycles, requeueCodeLifecycleTickets } from './project-lifecycle.js';
import { appendEvent } from './store/events.js';
import type { NewEvent } from './store/events.js';
import { jobReports, retireSelfAuditOnceReplaced, ROTATION_JOB_NAME, seedBuiltinJobs, syncAuditJobs, syncBlogJob, syncChatgptJob, syncHousekeepingJobs, syncShadowJudgeJob } from './store/jobs.js';
import type { JobKind } from './store/jobs.js';
import { Redactor } from './store/redact.js';
import { meteredQuery } from './usage/model-calls.js';
import { createRunReports } from './coordinator/run-report.js';
import { createWorkbenchOutbox } from './workbench-outbox.js';
import { createUsageRowSink } from './usage/usage-rows.js';
import type { UsageRowSink } from './usage/usage-rows.js';
import type { ModelWorkload } from './usage/model-calls.js';
import { perTurnTotals } from './usage/turn-cost.js';
import { buttonTapText, parseAskTap, recordAskTap } from './messaging/ask-buttons.js';
import { clearQueueOnce } from './messaging/decision-queue.js';
import { runDecisionCountLog } from './messaging/decision-count-log.js';
import { SETTLED_QUEUE_TICKETS } from './messaging/queue-settled.js';
import type { WorkbenchQuestionCheckClient } from './clients/workbench.js';
import { createQuestionCheckedRunner, GATEKEEPER_AGENT, GATEKEEPER_READER_AGENT } from './messaging/question-check.js';
import { approveTapReply, createBoardroomAskRunner, loadApproveToken } from './messaging/boardroom-asks.js';
import { runtimeDigestLine } from './runtime-parts.js';
import { grantOverrideOnTap } from './usage/override-offers.js';
import { createDependencySweeper } from './leon/dependency-unblock.js';
import { createShippedCloseHandler } from './release/close-on-answer.js';
import { createTicketAnswerHandler } from './leon/ticket-decisions.js';
import { createKevinDecisionRecorder } from './kevin-decision-record.js';
import { createTelegram } from './telegram.js';
import { createSelfStartCheck } from './scheduler/sensitivity-check.js';
import { createQuestionCheck } from './question-check.js';
import { createTicketStartGate } from './ticket-starts.js';
import { parseTriageTap } from './messaging/triage-buttons.js';
import type { TriageTap } from './messaging/triage-buttons.js';
import { runTriageQuery } from './triage/agent.js';
import { createRepoDocsReader } from './triage/repo-docs.js';
import { createMessageRouter, ROUTER_PRIORITY } from './message-router.js';
import { boardroomAddress, restoreModelSettings, runModelSettingsSync } from './model-settings-sync.js';
import { routerFacts } from './router-facts.js';
import { createTriageRunner, runTriage, sweepOnly, TRIAGE_PRIORITY } from './triage/runner.js';
import { capabilityFingerprint, weeklyCapabilityLine, weeklyCapabilityReport } from './triage/capability-ledger.js';
import type { CapabilityConfig } from './triage/capability-ledger.js';
import { connectPreflightPosts } from './triage/preflight-post.js';
import { rerouteGate, rerouteReport, weeklyRerouteLine } from './reroute/report.js';
import { markHandoff, refreshHandoffs } from './handoffs.js';
import { createRerouter, REROUTE_AGENT } from './reroute/router.js';
import { createTriageTapHandler } from './triage/tap.js';
import { createTypedStartHandler } from './triage/typed-start.js';
import { healthUrlStatus } from './clients/health-url.js';
import { Pacer } from './usage/pacer.js';
import { createUsageProbe } from './usage/probe.js';
import { readingsFromRateLimitInfo } from './usage/readings.js';
import type { OwnerButtonTap, OwnerMessage, Telegram, TelegramSendOptions } from './telegram.js';
import { ApiRouter } from './web/api.js';
import { statsReaderOrigin } from './web/stats-reader.js';
import { createBlockedTicketCache, createTicketStatusCache } from './web/ticket-status-cache.js';
import { createClientGate } from './web/client-gate.js';
import { createProxyWatch } from './web/proxy-watch.js';
import { defaultSiteDir, loadStaticSite } from './web/static.js';
import { EventStream } from './web/stream.js';
import { checkWorkbenchContract } from './workbench-contract-check.js';

const LEON_AGENT = 'bullpen-leon';
const HTTP_NOT_FOUND = 404;
const KEG_MINTER_AGENT = 'bullpen-supervisor';
const DIRECTIVE_ZERO = 0;
const RELEASE_AGENT = 'bullpen-release';
const AUDIT_AGENT = 'bullpen-audit';
const STARTED_AT = Date.now();
const BLOG_AGENT = 'bullpen-blog';
const TRIAGE_AGENT = 'bullpen-triage';
const CHATGPT_AGENT = 'bullpen-chatgpt';
const HEARTBEAT_MS = 600_000;
const SHUTDOWN_REASON = 'shutdown';
const SHUTDOWN_WAIT_MS = 5_000;
const APP_ACTOR = 'bullpen';
const PUSH_HEALTH_LABEL = 'push-health';
const PREFLIGHT_EVERY_SECONDS = 1_800;
const HEALING_EXIT_CODE = 75;

export interface AppDeps {
  fetch: typeof fetch;
  readSecretId: () => Promise<string>;
  processEnv: NodeJS.ProcessEnv;
  port: number;
}

export interface App {
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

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

async function probeHealthUrl(url: string, fetchFn: typeof fetch): Promise<ProbeOutcome> {
  const status = await healthUrlStatus(url, url, fetchFn);
  const code = status.detail['status'];
  return { healthy: status.healthy, detail: typeof code === 'number' ? `HTTP ${code}` : 'no HTTP status' };
}

function sleepUnref(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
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

async function countReadyTickets(workbench: WorkbenchClient, projects: ProjectConfig[]): Promise<number> {
  const perProject = await Promise.all(projects.map((project) => workbench.listReady(project.workbenchProject)));
  return perProject.reduce((total, tickets) => total + tickets.filter((ticket) => ticket.dispatchHold === undefined).length, 0);
}

const PROJECT_SYNC_INTERVAL_MS = 5 * 60_000;
const FIRST_PROJECT_SYNC_MAX_WAIT_MS = 20_000;

async function savedSecret(getSecret: (name: SecretName) => Promise<string>, name: SecretName): Promise<string | undefined> {
  try {
    return await getSecret(name);
  } catch (error) {
    if (error instanceof SecretError && error.code === 'vault_secret_missing') return undefined;
    throw error;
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
  meter: { db: DatabaseSync; redactor: Redactor; usageRows: UsageRowSink; workload: ModelWorkload };
  essential?: EssentialOverflow;
}

function auditQuery(deps: AuditQueryDeps): QueryFn {
  const billed = deps.essential?.wrap(query, deps.meter.workload) ?? query;
  return meteredQuery((params) => (async function* () {
    const env = deps.buildEnv(await deps.getSecret('claude-oauth-token'));
    for await (const message of billed({ ...params, options: { ...params.options, env, cwd: deps.cwd } })) {
      if (message.type === 'rate_limit_event') deps.pacer.observe(readingsFromRateLimitInfo(message.rate_limit_info, 'leon', new Date().toISOString()));
      yield message;
    }
  })(), deps.meter.db, deps.meter.redactor, deps.meter.workload, deps.meter.usageRows);
}

interface LateBindings {
  telegram: Telegram | undefined;
  notifier: Notifier | undefined;
  heartbeat: HeartbeatRunners | undefined;
  officePush: SnapshotPusher | undefined;
  healer: Healer | undefined;
  releaseJob: ReleaseJob | undefined;
}

export async function buildApp(config: AppConfig, deps: AppDeps): Promise<App> {
  const beckwithNames = new Set(beckwithNamesOf(config.beckwithProjects ?? []));
  const guardedProjects = config.projects.filter((project) => hasGuardedPush(project) || beckwithNames.has(project.name)).map((project) => project.name);
  const layoutProblems = prepareDataDirs(config.dataDir, config.coordUser, realFsOps, config.projects.map((project) => project.name), {
    user: config.guardedCoordUser,
    projectNames: guardedProjects,
  }, { user: config.prototypeCoordUser, projectNames: [] }, config.coordSlotUidBase !== undefined);
  assertNoCriticalLayoutProblems(layoutProblems);
  const db = openDatabase(join(config.dataDir, DB_FILE_NAME));
  applyCodeLifecycles(db, config.projects, isProtectedProject);
  const capabilityConfig: CapabilityConfig = { get projects() { return config.projects; }, isProtected: isProtectedProject };
  seedDirectiveZero(db);
  seedBuiltinJobs(db, config.heartbeatMinutes);
  syncAuditJobs(db, config.factoryPhase);
  retireSelfAuditOnceReplaced(db);
  syncBlogJob(db, config.blogSchedule);
  syncShadowJudgeJob(db, isShadowOn(config.shadow));
  syncChatgptJob(db, config.chatgptUsers !== undefined);
  const housekeepingTasks = await loadTasks();
  syncHousekeepingJobs(db, housekeepingTasks);
  const redactor = new Redactor();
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
  const kegMinter = createKegMinterClient({ baseUrl: config.kegUrl, agent: KEG_MINTER_AGENT, fetch: deps.fetch });
  const { readServiceKegToken, hasServiceKegToken, hasDispatchKegToken, readMinterToken } = createKegTokenResolver(getSecret, {
    catalog: (minterToken) => kegMinter.serviceCatalog(minterToken),
  });
  const listOwnSelfDeploys = async (sinceIso: string) => {
    const minterToken = await readMinterToken();
    if (minterToken === undefined) throw new SecretError('vault_secret_missing', 'keg-minter-token');
    return kegMinter.listSelfDeploys(sinceIso, minterToken);
  };
  const listOwnQuietRestarts = async () => {
    const minterToken = await readMinterToken();
    if (minterToken === undefined) throw new SecretError('vault_secret_missing', 'keg-minter-token');
    return kegMinter.listQuietRestarts(minterToken);
  };

  restoreModelSettings({ db, redactor });
  const workbenchToken = await loadWorkbenchToken(getSecret, (payload) => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { ...payload } });
  });
  const approveToken = await loadApproveToken(getSecret, (message) => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'approve_token', message } });
  });
  const approveAsks = approveToken === undefined ? undefined : createWorkbenchAskClient({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: approveToken });
  const late: LateBindings = { telegram: undefined, notifier: undefined, heartbeat: undefined, officePush: undefined, healer: undefined, releaseJob: undefined };
  const reportOutboxLoss = (message: string): void => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'workbench_outbox', message } });
  };
  const outbox = createWorkbenchOutbox({
    db,
    now: () => new Date(),
    tellLost: async (lost, tries) => {
      if (late.notifier === undefined) throw new Error('the notifier is not started');
      await late.notifier.notify({ kind: 'exception', about: { cause: 'workbench outbox gave up' }, text: `Workbench did not take a record from me for days, so I stopped sending it: ${lost}.` });
      reportOutboxLoss(`gave up after ${tries} tries: ${lost}`);
    },
    reportError: reportOutboxLoss,
  });
  const usageRows = createUsageRowSink({
    db,
    outbox,
    poster: createWorkbenchUsageRowPoster({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'usage_rows', message } }),
  });
  const runReports = createRunReports({
    db,
    outbox,
    reporter: (agent) => createWorkbenchRunReporter({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken }),
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'run_report', message } }),
    now: () => new Date(),
  });
  const preflightPosts = connectPreflightPosts({
    db,
    outbox,
    poster: createWorkbenchPreflightPoster({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
    fingerprint: () => capabilityFingerprint(capabilityConfig),
    everySeconds: PREFLIGHT_EVERY_SECONDS,
    now: () => new Date(),
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'preflight_post', message } }),
  });
  const ownVersionsClientFor = (agent: string): WorkbenchClient =>
    recordingOwnVersions(createWorkbenchClient({ baseUrl: config.workbenchUrl, agent, fetch: deps.fetch, token: workbenchToken, waitUrl: config.publicUrl, kevinTelegramId: String(config.telegramOwnerId), ...(approveToken === undefined ? {} : { approveToken }) }), db, () => new Date());
  const ownerMessages = createOwnerMessageRecords({ db, redactor, outbox, clientFor: ownVersionsClientFor, now: () => new Date() });
  void outbox.flush();
  const workbenchFor = (agent: string): WorkbenchClient => ownerMessages.recording(agent);
  const authCutover = createAuthCutoverSource({
    store: sqliteAuthCutoverStore(db),
    isAbsent: (error) => error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND,
    read: createWorkbenchAuthInfoReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    onReadFailure: (reason) => {
      appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'workbench_auth_info', reason } });
    },
  });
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
  const usageProbe = createUsageProbe({
    query,
    turn: { query, usageRows },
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
  const abort = new AbortController();
  const pushWatchAbort = new AbortController();
  const pushWatches = new Set<Promise<void>>();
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
  const kegReleases = createKegRequester(config.kegUrl, KEG_MINTER_AGENT, deps.fetch);
  const essential = createEssentialOverflow({
    db,
    redactor,
    caps: config.failoverCaps,
    tz: config.tz,
    now: () => new Date(),
    getKey: async () => {
      try {
        return await getSecret('anthropic-overflow-key');
      } catch (error) {
        if (error instanceof SecretError) return undefined;
        throw error;
      }
    },
  });
  const liveCheck = new LiveCheckGate({
    query: auditQuery({ getSecret, buildEnv: (oauthToken) => buildLeonEnv(oauthToken), cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'live_check' }, essential }),
    fetch: deps.fetch,
    redact: (text) => redactor.redact(text),
    dataDir: config.dataDir,
    now: () => Date.now(),
    perProject: config.liveCheckProjects,
    diffRoutes: config.screenshotDiffRoutes,
    sleep: (ms) => sleepUnref(ms, pushWatchAbort.signal),
    releases: (service, token) => kegReleases({ method: 'GET', path: `/api/services/${encodeURIComponent(service)}/releases`, token }),
    deployJob: (jobId, token) => kegReleases({ method: 'GET', path: `/api/jobs/${encodeURIComponent(jobId)}`, token }),
    prototypeHealth: async (name) => (await prototypeKeg.list()).items.find((item) => item.name === name)?.health ?? undefined,
    prototypeAddress: async (name) => (await prototypeKeg.list()).items.find((item) => item.name === name && item.state === 'active')?.url,
    pushDeployment: async (project, commit) => {
      const slug = repoSlugOf(project.repo);
      if (slug === undefined) return `${project.repo} is not a GitHub repository Bullpen can read deployments of`;
      const token = await getSecret(githubTokenSecretOf(project));
      redactor.register(token);
      return githubDeploymentProblem({ fetch: deps.fetch }, slug, commit, token);
    },
    uiSmoke: async (project, commit) => {
      const slug = repoSlugOf(project.repo);
      if (slug === undefined) return { kind: 'failed', reason: `${project.repo} is not a GitHub repository Bullpen can read CI screenshots of` };
      const token = await getSecret(githubTokenSecretOf(project));
      redactor.register(token);
      return githubUiSmokeProof({ fetch: deps.fetch }, slug, commit, token);
    },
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
  const credentialProbe = createCredentialProbe({ db, redactor, check: (token) => probeGithubToken(deps.fetch, token), getSecret, projects: () => config.projects, now: () => new Date() });
  const documentDigest = createDocumentDigest({
    db,
    redactor,
    workbench: workbenchFor(PROPOSAL_AGENT),
    update: createWorkbenchDocumentUpdater({ baseUrl: config.workbenchUrl, agent: PROPOSAL_AGENT, fetch: deps.fetch, token: workbenchToken }),
    now: () => new Date(),
  });
  const containers = createContainerHost({
    db,
    redactor,
    port: config.agentPort,
    wanted: (config.containerProjects?.length ?? 0) > 0 || beckwithNames.size > 0,
    bind: config.agentBind,
    sources: config.agentSources,
    endedRuns: config.agentEndedRuns,
    readLauncherToken: () => savedSecret(getSecret, 'agent-launcher-token'),
    readBeckwithToken: beckwithNames.size === 0 ? undefined : () => savedSecret(getSecret, 'agent-launcher-token-beckwith'),
    releasedCommit: createReleasedCommit({
      read: async () => {
        const token = await readMinterToken();
        return token === undefined ? undefined : runningCommit({ kegUrl: config.kegUrl, agent: KEG_MINTER_AGENT, token }, deps.fetch);
      },
      now: Date.now,
      warn: (message) => {
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'agent_released_commit', message } });
      },
    }),
  });
  const gateMaxWaitMs = commandGateMaxWaitMs(config.commandMaxMinutes);
  const commandGate = new CommandGate({ db, record: (event) => appendEvent(db, redactor, event), maxWaitMs: gateMaxWaitMs });
  let commandGateServer: CommandGateServer | undefined;
  const supervisor = new Supervisor({
    commandGate: () => commandGateServer,
    containerRuns: containers.runtime,
    documentDigest,
    liveCheck,
    questions: createWorkbenchQuestionClient({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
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
    trustedGit: createGitRunner(),
    spawnClaude: spawnClaudeFromPath,
    now: () => new Date(),
    heartbeatMs: HEARTBEAT_MS,
    githubPulls: createGitHubPullReader({ fetch: deps.fetch }),
    githubPullOpener: createGitHubPullOpener({ fetch: deps.fetch }),
    transcriptsDir,
    kegMinter,
    kegSelfDeploys: {
      getSelfDeploy: (id, minterToken) => getSelfDeploy({ kegUrl: config.kegUrl, agent: KEG_MINTER_AGENT, token: minterToken }, id, deps.fetch),
      listSelfDeploys: (sinceIso, minterToken) => kegMinter.listSelfDeploys(sinceIso, minterToken),
    },
    onRunEnd: (run) => {
      void late.officePush?.();
      const heartbeat = late.heartbeat;
      if (heartbeat === undefined) return;
      void (async () => {
        try {
          if (!abort.signal.aborted) await late.releaseJob?.runEnded();
        } catch (error) {
          appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'release_run_end', message: errorMessage(error) } });
        }
        await heartbeat.afterRunEnd(run);
      })();
    },
    onLateRecovery: () => startWorkAfterRestart(),
    onPushDeployDone: ({ project, ticket, commit }) => {
      const record = (kind: 'error' | 'health', payload: Record<string, unknown>): void => {
        if (pushWatchAbort.signal.aborted) return;
        try {
          appendEvent(db, redactor, { actor: APP_ACTOR, kind, project: project.name, ticket, payload });
        } catch {}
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
        (result) => record('health', { source: 'push_deploy', result, ok: result === 'healthy' || result === 'skipped', commit: commit ?? null }),
        (error: unknown) => logError('push_health', error instanceof Error ? error.message : String(error)),
      ).finally(() => pushWatches.delete(tracked));
      pushWatches.add(tracked);
    },
    dispatchHold: () => late.healer?.holdReason(),
    releaseHold: () => late.releaseJob?.holdReason(),
    releaseAdmitsShort: () => late.releaseJob?.admitsShortStarts() === true,
    ...(config.credentialProbe ? { recheckGithubCredentials: () => credentialProbe.probeAll() } : {}),
    notify: async (notice) => {
      if (late.notifier === undefined) throw new Error('notifier is not started');
      return late.notifier.notify(notice);
    },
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
  checkSecretShape(db, redactor, 'claude-oauth-token', oauthToken, [OAUTH_TOKEN_PREFIX]);
  await warnIfGithubTokenMalformed(getSecret, db, redactor, config.projects);
  const buildLeonEnv = (token: string): Record<string, string> =>
    prepareLeonEnv({ oauthToken: token, processEnv: deps.processEnv, dataDir: config.dataDir });
  const startupEnv = buildLeonEnv(oauthToken);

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
      const target = opts.topic === undefined ? undefined : topicTarget(db, opts.topic);
      if (opts.topic !== undefined && target === undefined) throw new Error('the topic is gone');
      await late.telegram.edit(messageId, text, opts.buttons ?? [], opts.layout, target);
    },
    remove: async (messageId) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      await late.telegram.remove(messageId);
    },
    setButtons: async (messageId, buttons) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      await late.telegram.setButtons(messageId, buttons);
    },
    decisionQueue: config.decisionQueue,
    newsletter: true,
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
  const prepareProject = (project: ProjectConfig): void => {
    logLayoutProblems(db, redactor, prepareDataDirs(config.dataDir, config.coordUser, realFsOps, [...config.projects, project].map((each) => each.name), {
      user: config.guardedCoordUser,
      projectNames: guardedProjects,
    }, {
      user: config.prototypeCoordUser,
      projectNames: [...config.projects, project].filter((each) => each.prototype !== undefined).map((each) => each.name),
    }, config.coordSlotUidBase !== undefined));
  };
  const projectSync = (): Promise<void> => syncWorkbenchProjects({
    db,
    redactor,
    workbench: leonWorkbench,
    token: () => getSecret(DEFAULT_GITHUB_TOKEN_SECRET),
    fetch: deps.fetch,
    projects: config.projects,
    excluded: config.excludedProjects ?? [],
    isProtected: isProtectedProject,
    prepareProject,
  });
  const prototypeSync = (): Promise<void> => syncPrototypes({
    db,
    redactor,
    now: () => new Date(),
    notify: (notice) => notifier.notify(notice),
    keg: prototypeKeg,
    workbench: leonWorkbench,
    saveProject,
    projects: config.projects,
    prepareProject,
  });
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
    notify: (notice) => notifier.notify(notice),
    now: () => new Date(),
  });
  const selfStartCheck = createSelfStartCheck({
    db, redactor,
    query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'start_check' } }),
  });
  const questionCheck = createQuestionCheck({
    db, redactor,
    query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'question_check' } }),
  });
  const leonMemory = {
    dataDir: config.dataDir,
    fs: realFsOps,
    exec: createCoordExec(config.coordUser),
    ...(config.guardedCoordUser === undefined ? {} : { guardedExec: createCoordExec(config.guardedCoordUser) }),
    ...(config.prototypeCoordUser === undefined ? {} : { prototypeExec: createCoordExec(config.prototypeCoordUser) }),
  };
  const leonNotify = createLeonNotify(turn, (notice) => notifier.notify(notice));
  const recordKevinDecision = createKevinDecisionRecorder({ db, redactor, asks: approveAsks, ownerTelegramId: config.telegramOwnerId, tellKevin: (text) => notifier.notify({ kind: 'command_reply', text }) });
  const leonTools = buildLeonTools({ questionCheck, recordKevinDecision, db, redactor, projects: config.projects, workbench: leonWorkbench, keg, selfDeploys: listOwnSelfDeploys, secretStoreHealth: () => secrets.checkHealth(), supervisor, notify: leonNotify.notify, turn, pacer, tz: config.tz, selfTrustedCreators: config.selfTrustedCreators, authCutover, memory: leonMemory, ticketStarts, prototypes: prototypeKeg, actThenTell: config.actThenTell, ticketPriority: config.ticketPriority, usageTarget: config.usageTarget, usageOverride: config.usageOverride, runtimeSettings: config.runtimeSettings, failoverLine: () => failoverStatusLine(db, config.failoverCaps, new Date(), config.tz) });
  const foreignClaims = createForeignClaimsReader(leonWorkbench, () => config.projects.map((project) => project.workbenchProject));
  const leon = createLeon({
    foreignClaims,
    ...(config.leonAdvisor ? LEON_ADVISOR_TRIAL : {}),
    systemPrompt: leonSystemPrompt({ actThenTell: config.actThenTell, trustedStarts: config.trustedStarts }),
    query: meteredQuery(essential.wrap(perTurnTotals(query, db), 'leon_chat'), db, redactor, 'leon_chat', usageRows),
    tz: config.tz,
    turn,
    db,
    redactor,
    tools: leonTools,
    shadow: createShadow({
      query, db, redactor, settings: config.shadow, tools: leonTools, systemPrompt: leonSystemPrompt({ actThenTell: config.actThenTell, trustedStarts: config.trustedStarts }),
      env: () => startupEnv, cwd: config.dataDir, now: () => new Date(),
      admit: async () => (await pacer.admit({ priority: SHADOW_PRIORITY, activeRuns: supervisor.localRunCount() })).allow,
    }),
    env: () => startupEnv,
    getSecret,
    buildEnv: buildLeonEnv,
    cwd: config.dataDir,
    get projectNames() {
      return config.projects.map((project) => project.name);
    },
    onRateLimit: (info) => pacer.observe(readingsFromRateLimitInfo(info, 'leon', new Date().toISOString())),
  });

  const now = (): Date => new Date();
  const liveOverrides = { limits: config.runLimits, tz: config.tz, now, beckwithConfigured: beckwithNames.size > 0 };
  const policies = secretPolicies(config.canaryMaxAgeDays);
  const secretsDue = createSecretsDue({ db, redactor, tz: config.tz, now, secrets, writes: config.rotationWrites, policies });
  const trace = createTracer(db, Date.now, (error) => logWebError(db, redactor, 'trace', error));
  const releaseJob = createReleaseJob({
    trace,
    db, redactor, config, supervisor, kegMinter, minterAgent: KEG_MINTER_AGENT, usageRows,
    autonomyAllowed: async () => getDirective(db, DIRECTIVE_ZERO)?.active === true && (await releaseProjectActive(leonWorkbench, config.projects)),
    isTrustedAnchor: async (ticket) => refuseUntrustedSelfTicket(ticket, SELF_PROJECT, config.projects, config.selfTrustedCreators, await authCutover()) === undefined, readMinterToken, fetch: deps.fetch,
    trustedGit: createGitRunner(), workbench: workbenchFor(RELEASE_AGENT), onHoldLifted: () => void late.heartbeat?.dispatchSoon(), recordLiveRelease: async (release) => {
      const token = await readReleaseToken(getSecret, workbenchToken, (payload) => {
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { ...payload } });
      });
      return createWorkbenchLiveRecorder({ baseUrl: config.workbenchUrl, agent: RELEASE_AGENT, fetch: deps.fetch, token })(release);
    },
    judgeQuery: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'close_judge' }, essential }),
    notify: (notice) => notifier.notify(notice),
    attest: createReviewerAttester({
      readKey: () => secrets.getReviewerKey(),
      now: () => Date.now(),
      warn: (reason) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'reviewer_attestation', reason } }),
    }),
  });
  late.releaseJob = releaseJob;
  const heartbeat = createHeartbeatRunners({
    trace,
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
    selfStartCheck,
    dispatcher: supervisor,
    stopping: abort.signal,
    awaitsRestartLook: true,
    docsGaps: () => supervisor.checkDocsGaps(),
    unblockDependencies: createDependencySweeper({ db, redactor, projects: config.projects, workbench: leonWorkbench }, now),
    handoffs: () => refreshHandoffs({ db, redactor, workbench: leonWorkbench, now }),
    inferOrdering: createOrderingSweeper({ db, redactor, projects: config.projects, workbench: leonWorkbench, now }),
    ...(releaseJob === undefined ? {} : { release: releaseJob }),
    outages: () => worldFeedOutages(db),
    foreignClaims,
    reportOkrs: createOkrReporter({
      db, redactor, now, fetch: deps.fetch, projects: config.projects, selfProject: SELF_PROJECT, heartbeatMinutes: config.heartbeatMinutes,
      token: (project) => getSecret(githubTokenSecretOf(project)),
      post: createWorkbenchOkrPoster({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    }),
  });
  late.heartbeat = heartbeat;
  const workbenchPoll = createWorkbenchPoll({
    db,
    redactor,
    readEvents: createWorkbenchEventReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    dispatchSoon: () => heartbeat.dispatchSoon(),
    stopping: abort.signal,
  });
  const triageActivity = new ActivityFlag();
  const history = new HistorySource({
    db,
    workbench: createWorkbenchHistoryReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }),
    timeZone: config.tz,
    now,
    onError: (error) => logWebError(db, redactor, 'history', error),
  });
  const snapshotPush = config.blogPublishUrl === undefined ? undefined : createSnapshotPusher({
    db,
    redactor,
    baseUrl: config.blogPublishUrl,
    fetch: deps.fetch,
    getSecret,
    now,
    snapshot: async () => {
      const feed = await history.current();
      return feed === undefined ? undefined : buildOfficeSnapshot({
        db,
        projects: config.projects,
        publicProjects: config.publicProjects,
        now,
        activeRuns: () => supervisor.activeRuns(),
        leonBusy: () => turn.isOpen(),
        triageBusy: () => triageActivity.isActive(),
        history: feed,
      });
    },
  });
  const worldPush = config.blogPublishUrl === undefined ? undefined : createWorldFeedPusher({
    db, redactor, baseUrl: config.blogPublishUrl, fetch: deps.fetch, getSecret, now, projects: config.projects, publicProjects: config.publicProjects,
    history: () => history.current(), signal: pushWatchAbort.signal,
  });
  const detailsPush = config.blogPublishUrl === undefined ? undefined : createWorldDetailsPusher({
    db, redactor, baseUrl: config.blogPublishUrl, fetch: deps.fetch, getSecret, now, projects: config.projects, publicProjects: config.publicProjects,
    history: () => history.current(), subjects: () => history.subjects(),
  });
  const officePush: SnapshotPusher | undefined = snapshotPush === undefined ? undefined : async () => {
    await Promise.all([snapshotPush(), worldPush?.(), detailsPush?.()]);
  };
  late.officePush = officePush;
  const withOfficePush = (runner: JobRunner): JobRunner => (officePush === undefined ? runner : pushAfterJob(runner, officePush));
  const briefDeps = {
    db,
    redactor,
    notifier,
    newsletter: config.decisionQueue,
    tz: config.tz,
    now,
    readyCount: () => countReadyTickets(leonWorkbench, config.projects),
    missingKegTokens: () => missingKegServices(kegServicesOf(config.projects), hasDispatchKegToken),
    auditLine: () => latestAuditLine(db, now()),
    learnedLine: () => learnedChangedLine(db, now()),
    staleWaits: () => currentWaitRows({ listEvents: createTicketEventReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken }), projects: config.projects, inactiveProjects: async () => inactiveWorkbenchProjects(leonWorkbench), listTasks: (projectId, status) => leonWorkbench.listTasks(projectId, status), onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'stale_waits', message } }), onUnlisted: (message) => { throw new Error(message); } }).then((rows) => groupStaleWaits(rows, now())),
    stuckWork: (at: Date) => readStuckWork({ db, leftoverWorkDirs: () => supervisor.leftoverWorkDirs(), folderTime: (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs, ticketStatus: async (id) => (await leonWorkbench.getTicketState(id)).ticket.status }, at),
    failoverLine: () => failoverStatusLine(db, config.failoverCaps, now(), config.tz),
    runtimeLine: () => (config.runtimeSettings ? runtimeDigestLine() : undefined),
    capabilityLine: () => {
      const baseline = weeklyCapabilityReport(db, capabilityFingerprint(capabilityConfig), now());
      const lines = [weeklyCapabilityLine(baseline), weeklyRerouteLine(rerouteReport(db, now()), config.reroute.mode, rerouteGate(db, baseline, now()))].filter((line) => line !== undefined);
      return lines.length === 0 ? undefined : lines.join(' ');
    },
    selfDeploys: listOwnSelfDeploys,
    quietRestarts: listOwnQuietRestarts,
    ticketState: (id: string) => leonWorkbench.getTicketState(id),
    flow: async () => (await history.current())?.flow,
    dependencies: (at: Date, windowMs: number) => dependencyHealth(db, at, windowMs),
  };
  const audit = createAuditRunner({
    db,
    redactor,
    tz: config.tz,
    now,
    pacer,
    activeRuns: () => supervisor.localRunCount(),
    phase: config.factoryPhase,
    audit: (scope, usage) => runAudit({
      query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'audit' } }),
      db,
      redactor,
      workbench: workbenchFor(AUDIT_AGENT),
      digest: documentDigest,
      transcriptsDir,
      memory: createMemoryReader({ memory: leonMemory, projects: config.projects }),
      projects: config.projects,
      testSources: { projects: config.projects, listProjects: () => workbenchFor(AUDIT_AGENT).listProjects(), repoOf: (project) => supervisor.repoOf(project) },
      now,
    }, scope, usage),
  });
  const reportQuery = auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'audit' } });
  const report = createReportRunner({
    db,
    redactor,
    now,
    pacer,
    activeRuns: () => supervisor.localRunCount(),
    createDocument: (input) => workbenchFor(AUDIT_AGENT).createDocument(input),
    submitDocument: (...submission) => workbenchFor(AUDIT_AGENT).submitDocument(...submission),
    readDocument: createWorkbenchDocumentReader({ baseUrl: config.workbenchUrl, agent: AUDIT_AGENT, fetch: deps.fetch, token: workbenchToken }),
    digest: documentDigest,
  }, [tokenReport({
    query: reportQuery,
    readSpend: createWorkbenchSpendReader({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
  }), patternsReport({
    query: reportQuery,
    db,
    redactor,
    workbench: workbenchFor(AUDIT_AGENT),
    transcriptsDir,
    memory: createMemoryReader({ memory: leonMemory, projects: config.projects }),
    projects: config.projects,
    fixProjects: config.projects.map((project) => project.workbenchProject),
    repos: { projects: config.projects, listProjects: () => workbenchFor(AUDIT_AGENT).listProjects(), repoOf: (project) => supervisor.repoOf(project) },
    labelledTickets: createWorkbenchLabelReader({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
    now,
  }), complexityReport({
    query: reportQuery,
    db,
    redactor,
    history: createWorkbenchHistoryReader({ baseUrl: config.workbenchUrl, agent: AUDIT_AGENT, fetch: deps.fetch, token: workbenchToken }),
    getTicket: (id) => workbenchFor(AUDIT_AGENT).getTicket(id),
    authCutover,
    now,
  })]);
  const questionCheckClient = async (): Promise<WorkbenchQuestionCheckClient | undefined> => {
    const token = await getSecret('workbench-question-token').catch(() => '');
    return token === '' ? undefined : createWorkbenchQuestionCheckClient({ baseUrl: config.workbenchUrl, agent: GATEKEEPER_AGENT, fetch: deps.fetch, token });
  };
  const checkThenPost = createQuestionCheckedRunner({
    db,
    redactor,
    now,
    query,
    usageRows,
    cwd: config.dataDir,
    env: () => startupEnv,
    pacer,
    client: questionCheckClient,
    getTicket: (id) => workbenchFor(GATEKEEPER_READER_AGENT).getTicket(id),
    listComments: (id, limit) => workbenchFor(GATEKEEPER_READER_AGENT).listComments(id, limit),
  }, createBoardroomAskRunner({ db, redactor, asks: approveAsks, notifier, now, ownerTelegramId: config.telegramOwnerId }));
  const shadowJudge = createShadowJudgeRunner({
    db,
    pacer,
    activeRuns: () => supervisor.localRunCount(),
    judge: () => judgePendingTurns({ query: meteredQuery(query, db, redactor, 'shadow_judge', usageRows), db, redactor, cwd: config.dataDir, env: () => startupEnv }),
  });
  const blogRunners: Partial<Record<JobKind, JobRunner>> = config.blogSchedule === undefined ? {} : {
    blog: createBlogRunner({
      pacer,
      activeRuns: () => supervisor.localRunCount(),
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
  const triageWorkbench = workbenchFor(TRIAGE_AGENT);
  const rerouteWorkbench = workbenchFor(REROUTE_AGENT);
  const reroute = createRerouter({
    db, redactor, workbench: rerouteWorkbench, capability: capabilityConfig, settings: config.reroute, now,
    isProtectedTicket: (ticket) => protectedProjectOfTicket(ticket, config.projects) !== undefined,
    refuse: (ticket) => refuseHandoff({ db, projects: config.projects, workbench: rerouteWorkbench, selfTrustedCreators: config.selfTrustedCreators, authCutover, now }, ticket),
  });
  const triage = createTriageRunner({
    db,
    redactor,
    pacer,
    activeRuns: () => supervisor.localRunCount(),
    sweepOnly: () => sweepOnly({ db, redactor, workbench: triageWorkbench, capability: capabilityConfig, preflightPosts, reroute, now }),
    triage: () => whileActive(triageActivity, () => runTriage({
      db,
      redactor,
      workbench: triageWorkbench,
      questions: createWorkbenchQuestionClient({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
      authCutover,
      capability: capabilityConfig,
      preflightPosts,
      reroute,
      lowUrgencyProjects: config.projects.filter((project) => project.kind === 'docs').map((project) => project.workbenchProject),
      protectedProjects: config.projects.filter(isProtectedProject).map((project) => project.workbenchProject),
      readingListProjects: config.projects.filter((project) => project.readingList === true).map((project) => project.workbenchProject),
      mayContinue: async () => (await pacer.admit({ priority: TRIAGE_PRIORITY, activeRuns: supervisor.localRunCount() })).allow,
      questionCheck,
      decide: (prompt) => runTriageQuery({ query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'triage' } }) }, prompt),
      repoDocs: createRepoDocsReader({
        exec: createCoordExec(config.coordUser),
        dataDir: config.dataDir,
        projects: config.projects,
        isRepoBusy: (name) => supervisor.activeRuns().some((run) => run.project === name),
      }),
    })),
  });
  const fileRotationTicket = async (ticket: RotationTicket): Promise<string> => {
    const projectId = config.projects.find((project) => project.name === SELF_DEPLOY_SERVICE)?.workbenchProject ?? SELF_DEPLOY_SERVICE;
    const filed = await leonWorkbench.createTicket({ ...ticket, projectId, status: 'ready' });
    return filed.id;
  };
  const rotation = createRotationRunner({ db, redactor, tz: config.tz, now, secrets, writes: config.rotationWrites, notifier, policies, fileTicket: fileRotationTicket });
  const housekeeper = new Housekeeper({
    tasks: housekeepingTasks,
    context: {
      db, redactor, now, fetch: deps.fetch, projects: () => config.projects, host: supervisor,
      isHeld: (project) => refuseHeldProject({ projectId: project.workbenchProject }, project) !== undefined,
      githubToken: (project) => getSecret(githubTokenSecretOf(project)),
    },
    notifier,
    autonomyAllowed: () => getDirective(db, DIRECTIVE_ZERO)?.active === true,
  });
  const chatgptRoots = new Map<number, GuardRoot>();
  const chatgptRunners: Partial<Record<JobKind, JobRunner>> = config.chatgptUsers === undefined ? {} : {
    chatgpt: createChatgptRunner({
      db,
      redactor,
      dataDir: config.dataDir,
      now,
      users: config.chatgptUsers,
      projects: config.projects,
      secret: getSecret,
      workbench: workbenchFor(CHATGPT_AGENT),
      forbidden: [config.baoSecretIdFile],
      get shutdown() {
        return abort.signal;
      },
      guardRoots: chatgptRoots,
      halted: () => {
        if (abort.signal.aborted) return 'Bullpen is stopping';
        return areStartsPaused(db) ? 'starts are paused' : undefined;
      },
    }),
  };
  const scheduler = new Scheduler({
    db,
    redactor,
    tz: config.tz,
    now,
    onInterrupted: createInterruptedJobNotice(notifier),
    everyTick: async () => releaseJob?.checkTestMemory(),
    syncAgenda: createJobAgenda({
      tz: config.tz,
      now,
      projectId: config.projects.find((project) => project.name === SELF_PROJECT)?.workbenchProject ?? SELF_PROJECT,
      followUps: createWorkbenchFollowUps({ baseUrl: config.workbenchUrl, agent: 'bullpen', fetch: deps.fetch, token: workbenchToken }),
      onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'job_agenda', message } }),
    }),
    runners: {
      heartbeat: withOfficePush(heartbeat.heartbeat),
      overnight_kickoff: withOfficePush(heartbeat.overnightKickoff),
      brief: createBriefRunner(briefDeps),
      digest: createDigestRunner(briefDeps),
      rotation,
      prompt: createPromptRunner({ leon, notifier, db }),
      audit,
      report,
      shadow_judge: shadowJudge,
      triage,
      boardroom_asks: checkThenPost,
      housekeeping: (job) => housekeeper.runJob(job.name),
      ...blogRunners,
      ...chatgptRunners,
    },
  });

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
  const typing = createTypingIndicator({
    sendTyping: async (signal) => {
      if (late.telegram === undefined) throw new Error('telegram is not started');
      await late.telegram.sendTyping(signal);
    },
    onError: (message) => appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'warn', payload: { stage: 'telegram_typing', message } }),
  });
  const ticketDecisions = createTicketAnswerHandler({
    db, redactor, projects: config.projects, workbench: leonWorkbench, now,
    handOff: async (ticket: string, why: string, tapped: boolean) => {
      const outcome = await markHandoff({ db, redactor, workbench: leonWorkbench, now, isProtected: (each) => protectedProjectOfTicket(each, config.projects) !== undefined }, { ticket, setBy: 'kevin', why, kevinTapped: tapped });
      return outcome.ok ? undefined : outcome.reason;
    },
    recordKevinDecision,
  });
  const liveCommit = async (): Promise<string | null | undefined> => {
    const token = await readMinterToken();
    return token === undefined ? undefined : recordedLiveCommit({ kegUrl: config.kegUrl, agent: KEG_MINTER_AGENT, token }, deps.fetch);
  };
  const ticketAnswers = createShippedCloseHandler({ db, redactor, workbench: leonWorkbench, now, recordKevinDecision, liveCommit, notify: (notice) => notifier.notify(notice) }, ticketDecisions);
  const handleTriageTap = createTriageTapHandler({
    db, redactor, workbench: triageWorkbench, notifier, recordKevinDecision,
    startNow: (ticket) => startApprovedTicket({
      projects: config.projects,
      candidates: startNowCandidates({ db, redactor, projects: config.projects, runLimits: config.runLimits, workbench: leonWorkbench, supervisor, pacer, hasKegToken: hasDispatchKegToken, now, selfTrustedCreators: config.selfTrustedCreators, authCutover, ticketStarts, trustedStarts: config.trustedStarts, selfStartCheck }),
      supervisor,
    }, ticket),
  });
  const typedStart = createTypedStartHandler({ db, now, tap: handleTriageTap, notify: (notice) => notifier.notify(notice) });
  const routeMessage = createOwnerMessageRouter({ db, redactor, leon, notifier, leonNoticesIn: leonNotify.noticesIn, publishBlogPost, holds: { tz: config.tz, now, lookupTicket: workbenchTicketLookup(leonWorkbench) }, web: { publicUrl: config.publicUrl, now }, failover: { caps: config.failoverCaps, tz: config.tz, now }, liveOverrides, lessons: { projects: config.projects, now }, typing, ticketAnswers, typedStart, ...(releaseJob === undefined ? {} : { releaseNow: (request) => releaseJob.requestNow(request) }) });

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
  const routeToAction = createMessageRouter({
    db,
    redactor,
    now,
    query: auditQuery({ getSecret, buildEnv: buildLeonEnv, cwd: config.dataDir, pacer, meter: { db, redactor, usageRows, workload: 'router' }, essential }),
    admit: async () => essential.admits(await pacer.admit({ priority: ROUTER_PRIORITY, activeRuns: supervisor.localRunCount(), skipConcurrency: true }), pacer.limitRejected()),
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
    canScreenshot: (project: ProjectConfig) => liveCheck.canPhotographOnRequest(project),
  };
  const sendScreenshot = async (name: string, caption: string): Promise<boolean> => {
    const project = config.projects.find((candidate) => candidate.name === name);
    const photo = project === undefined ? undefined : await liveCheck.photographOnRequest(project);
    if (photo === undefined) return false;
    if (late.telegram === undefined) throw new Error('telegram is not started');
    const telegram = late.telegram;
    await sendToTopic(topicDeps, name, (target) => telegram.sendPhotos(caption, [photo], target));
    return true;
  };
  const factsFor = async (match: (project: ProjectConfig) => boolean, deps = factsDeps): Promise<string[]> => {
    const project = config.projects.find(match);
    return project === undefined ? [] : routerFacts(deps, project);
  };
  const textOnlyFactsDeps = { ...factsDeps, canScreenshot: () => false };
  const routeGroup = createGroupRouter({
    db,
    redactor,
    now,
    projects: () => config.projects,
    notify: (notice) => notifier.notify(notice),
    ticketAnswers,
    ...(config.capture ? { fileInProject: createTopicRouting({ db, redactor, now, route: routeToAction, facts: (name) => factsFor((project) => project.name === name), capture, sendScreenshot, notify: (notice) => notifier.notify(notice) }) } : {}),
    route: routeMessage,
  });
  const routeInbound = async (message: OwnerMessage): Promise<void> => {
    if (message.group !== undefined) return routeGroup(message);
    if (config.capture && (await capture.message(message))) return;
    await routeMessage(message);
  };
  const approveTap = async (data: string): Promise<string | undefined> =>
    approveAsks === undefined ? undefined : approveTapReply({ db, redactor, asks: approveAsks, ownerTelegramId: config.telegramOwnerId }, data);
  const tappedMessage = (tap: OwnerButtonTap, text: string): OwnerMessage => {
    if (config.usageOverride) grantOverrideOnTap(db, redactor, tap.data);
    const askTap = parseAskTap(tap.data);
    return askTap === undefined ? { text, messageId: tap.messageId } : { text, messageId: tap.messageId, askTap };
  };
  const handleGroupTap = createGroupTapHandler({
    db,
    redactor,
    now,
    passOn: (tap, text) => routeMessage(tappedMessage(tap, text)),
    notify: (notice) => notifier.notify(notice),
    ticketAnswers,
    captureTap: async (data, messageId) => (isCaptureTap(data) ? (await capture.tap(data, messageId), true) : false),
    approveTap,
  });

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
        if (message.group === undefined) notifier.kevinWrote();
        enqueueMessage(message, settle);
      },
      voice: (voice, settle) => enqueueTurn('voice_turn', () => handleVoice(voice), settle),
      photo: (photo, settle) => {
        if (isBotPhotoCommand(photo)) enqueueTurn('bot_photo', () => setPhotoFromCommand(botPhotoDeps, photo), settle);
        else enqueueTurn('capture_photo', () => capture.photo(photo), settle);
      },
    }),
    onButton: async (tap) => {
      const group = tap.group;
      if (group !== undefined) {
        enqueueTurn('telegram_group_tap', () => handleGroupTap(tap, group));
        return;
      }
      const askReply = await approveTap(tap.data);
      if (askReply !== undefined) {
        await notifier.notify({ kind: 'command_reply', text: askReply });
        return;
      }
      if (await handleSeriesTap(tap.data, tap.messageId)) return;
      if (await notifier.queueTap(tap.data, tap.messageId)) return;
      notifier.markAnswered(tap.messageId);
      const triageTap = parseTriageTap(tap.data);
      if (triageTap !== undefined) {
        enqueueTriageTap({ ...triageTap, messageId: tap.messageId });
        return;
      }
      if (isUndoTap(tap.data)) {
        const reply = handleUndoTap(db, redactor, tap.data, now());
        if (reply !== undefined) await notifier.notify({ kind: 'command_reply', text: reply });
        return;
      }
      if (isHousekeepingTap(tap.data)) {
        housekeepingTap = Promise.all([housekeepingTap, housekeeper.tap(tap.data).catch(loopCrash('housekeeping_tap'))]).then(() => undefined);
        return;
      }
      if (isCaptureTap(tap.data)) {
        enqueueTurn('capture_tap', () => capture.tap(tap.data, tap.messageId));
        return;
      }
      const text = buttonTapText(db, tap.data);
      if (text === undefined) {
        appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'telegram_button', message: 'unknown button' } });
        return;
      }
      if (recordAskTap(db, redactor, tap.data) === 'repeat') return;
      enqueueMessage(tappedMessage(tap, text));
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

  const eventStream = new EventStream({ db, redactor });
  const reportTicketStatusError = (error: unknown): void => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'web_ticket_status', message: error instanceof Error ? error.message : String(error) } });
  };
  const recentTickets = createTicketStatusCache((id) => leonWorkbench.getTicketState(id), now, reportTicketStatusError);
  const olderTickets = createBlockedTicketCache(() => leonWorkbench.listBlocked(), now, reportTicketStatusError);
  const webApi = new ApiRouter({
    db,
    redactor,
    now,
    activeRuns: () => supervisor.activeRuns(),
    usage: () => pacer.status(),
    apiCredit: () => tierSpend(db, config.failoverCaps, 'anthropic', now(), config.tz),
    liveSettings: () => liveOverrideStatus(db, liveOverrides),
    serviceKeys: [...healthUrlByService.keys()],
    tz: config.tz,
    ticketStatus: (ticket, recent) => (recent ? recentTickets : olderTickets).statusOf(ticket),
    history: () => history.read(),
    capabilityFingerprint: () => capabilityFingerprint(capabilityConfig),
    rerouteMode: config.reroute.mode,
    statsReaderOrigin: statsReaderOrigin(config.publicUrl),
  });
  const webSite = loadStaticSite(defaultSiteDir(), config.publicUrl);
  if (webSite.index === undefined) {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'web_static', message: 'dist/web has no index.html: the web UI is not built' } });
  }
  const botkitReplies = {
    db,
    redactor,
    workbench: leonWorkbench,
    keep: async () => {},
    drop: async (name: string) => {
      await prototypeKeg.drop(name);
      const index = config.projects.findIndex((project) => project.prototype === name);
      if (index !== -1) config.projects.splice(index, 1);
    },
    now: () => new Date(),
    ownerId: config.telegramOwnerId,
    route: routeToAction,
    facts: (prototype: { name: string }) => factsFor((project) => project.prototype === prototype.name, textOnlyFactsDeps),
  };
  const server = createHealthServer({
    botkit: {
      db,
      redactor,
      now: () => new Date(),
      replies: botkitReplies,
      token: createBotkitTokenReader({ db, redactor, getSecret, now: () => Date.now() }),
    },
    isDbOk: () => isDbOk(db),
    githubCredential: () => credentialProbe.state(),
    lastPollOkAt: () => telegram.lastPollOkAt(),
    lastSchedulerTickAt: () => scheduler.lastTickAt(),
    jobReports: () => jobReports(db),
    startedAt: STARTED_AT,
    now: () => Date.now(),
    allowConnection: createConnectionGuard(config.trustedProxies, networkInterfaces),
    web: { publicOrigin: config.publicUrl, allowClient: createClientGate(config.webClientNets, config.trustedProxies), proxyWatch: createProxyWatch({ trustedProxies: config.trustedProxies, interfaces: networkInterfaces, now: () => new Date(), record: (event) => appendEvent(db, redactor, event) }), auth: { db, now: () => new Date() }, api: webApi, stream: eventStream, site: webSite },
  });
  const resourceGuard = buildResourceGuard(config, supervisor, chatgptRoots, commandGate, (event) => appendEvent(db, redactor, event));
  const loopCrash = (stage: string) => (error: unknown): void => {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage, message: error instanceof Error ? error.message : String(error) } });
  };
  let restartBeats: Promise<void> = Promise.resolve();
  const startWorkAfterRestart = (): void => {
    if (abort.signal.aborted) return;
    const started = heartbeat.afterRestart().catch((error: unknown) => reportSafely(loopCrash('after_restart'), error));
    restartBeats = Promise.all([restartBeats, started]).then(() => undefined);
  };
  const polling = new RestartableLoop((signal) => telegram.run(signal), abort.signal, loopCrash('telegram_loop'));
  const scheduling = new RestartableLoop((signal) => scheduler.run(signal), abort.signal, loopCrash('scheduler_loop'));
  let contractCheck: Promise<void> = Promise.resolve();
  let resending: Promise<void> = Promise.resolve();
  let staleAsks: Promise<void> = Promise.resolve();
  let outageRetries: Promise<void> = Promise.resolve();
  let deployRetries: Promise<void> = Promise.resolve();
  let dependencyChecks: Promise<void> = Promise.resolve();
  let decisionCountLog: Promise<void> = Promise.resolve();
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
    awaitingTurn: (runId) => commandGate.isWaiting(runId),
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
      await containers.start();
      commandGateServer = await startCommandGateServer(commandGate, gateMaxWaitMs);
      await Promise.race([projectSync(), sleepUnref(FIRST_PROJECT_SYNC_MAX_WAIT_MS, abort.signal)]);
      endLostToolCalls(db, redactor, { actor: LEON_ACTOR });
      await supervisor.reconcileOnStartup();
      await requeueCodeLifecycleTickets({ db, redactor, projects: config.projects, isProtected: isProtectedProject, isHumanOnly: isHumanOnlyTicket, workbench: leonWorkbench, now: () => new Date() });
      const boardroomUrl = boardroomAddress(config.boardroomUrl, config.kegUrl);
      void runModelSettingsSync({ db, redactor, fetch: deps.fetch, baseUrl: boardroomUrl }, abort.signal).catch(loopCrash('model_settings'));
      const readMeta = createWorkbenchMetaReader({ baseUrl: config.workbenchUrl, agent: LEON_AGENT, fetch: deps.fetch, token: workbenchToken });
      contractCheck = checkWorkbenchContract({ db, redactor, readMeta }).catch(loopCrash('workbench_contract'));
      scheduling.start();
      releaseJob?.resumeRequest();
      releaseJob?.resumeFollow();
      scheduleFirstCanaryRotation({ db, redactor, writes: config.rotationWrites, signal: abort.signal, runJob: () => scheduler.runNow(ROTATION_JOB_NAME) });
      void reportInterruptedMessages();
      polling.start();
      resending = runPendingResend(notifier, abort.signal, loopCrash('notice_resend'));
      staleAsks = runStaleAskSweep({ db, redactor, notifier, ticketState: (id) => leonWorkbench.getTicketState(id), now: () => new Date() }, abort.signal, loopCrash('stale_ask'));
      const healthUrl = (service: OutageService): string => (service === 'GitHub' ? 'https://github.com/' : new URL('/v1/sys/health', config.baoAddr).href);
      outageRetries = runOutageRetrySweep({ db, redactor, now: () => new Date(), healthy: (service) => httpReachable(healthUrl(service), deps.fetch), workbench: leonWorkbench, isProtectedTicket: (ticket) => protectedProjectOfTicket(ticket, config.projects) !== undefined }, abort.signal, loopCrash('outage_retry'));
      deployRetries = runDeployRetrySweep({ db, redactor, now: () => new Date(), projects: config.projects, isBarred: (project, ticket) => isBarredFromRedeploy(project, ticket, config.projects), workbench: leonWorkbench }, abort.signal, loopCrash('deploy_retry'));
      const probes = dependencyProbes({
        workbenchUrl: config.workbenchUrl, kegUrl: config.kegUrl, reachable: (url) => httpReachable(url, deps.fetch), secretStore: () => secrets.checkHealth(),
        memoryUsage: () => cgroupMemoryUsage(), diskUsage: () => diskUsage(config.dataDir), now: () => Date.now(),
      });
      dependencyChecks = runDependencyMonitor({ db, probes, now: () => Date.now(), onError: loopCrash('dependency_check') }, abort.signal);
      decisionCountLog = runDecisionCountLog({ db, now: () => new Date(), sleep: sleepUnref }, abort.signal, loopCrash('decision_count_log'));
      await listen(server, deps.port);
      supervisor.startBackgroundChecks();
      runPrototypeSync(prototypeSync, abort.signal, loopCrash('prototype_sync'));
      runPrototypeSync(projectSync, abort.signal, loopCrash('project_sync'), PROJECT_SYNC_INTERVAL_MS);
      if (config.credentialProbe) void runCredentialProbe(credentialProbe, abort.signal, loopCrash('credential_probe'));
      apiSpendCheck = runApiSpendCheck(spendCheckDeps, sleepUnref, abort.signal, loopCrash('api_spend_check'));
      resourceGuard.start();
      healer?.start();
      startWorkAfterRestart();
      runPrototypeSync(workbenchPoll, abort.signal, loopCrash('workbench_poll'), WORKBENCH_POLL_MS);
      void worldPush?.();
    },
    shutdown() {
      shuttingDown ??= shutdownOnce();
      return shuttingDown;
    },
  };
  const shutdownOnce = async (): Promise<void> => {
    abort.abort();
    releaseJob?.refuseSubmits();
    supervisor.close();
    await waitAtMost(healer?.stop() ?? Promise.resolve(), SHUTDOWN_WAIT_MS);
    await Promise.all(supervisor.activeRuns().map((run) => supervisor.stop(run.runId, SHUTDOWN_REASON)));
    await waitAtMost(Promise.all([polling.settled(), turns, scheduling.settled(), restartBeats, heartbeat.dispatchesSettled(), contractCheck, resending, staleAsks, outageRetries, deployRetries, dependencyChecks, decisionCountLog, apiSpendCheck, housekeepingTap]), SHUTDOWN_WAIT_MS);
    eventStream.close();
    await closeServer(server);
    await waitAtMost(containers.stop(), SHUTDOWN_WAIT_MS);
    await waitAtMost(supervisor.stopBackgroundChecks(), SHUTDOWN_WAIT_MS);
    await waitAtMost(resourceGuard.stop(), SHUTDOWN_WAIT_MS);
    await waitAtMost(commandGateServer?.close() ?? Promise.resolve(), SHUTDOWN_WAIT_MS);
    pushWatchAbort.abort();
    await waitAtMost(Promise.all([...pushWatches]), SHUTDOWN_WAIT_MS);
    if (releaseJob !== undefined) await waitAtMost(releaseJob.stop(), SHUTDOWN_WAIT_MS);
    db.close();
  };
  return app;
}

export class RestartableLoop {
  private controller: AbortController | undefined;
  private current: Promise<void> | undefined;
  private restarting = false;
  private readonly runs = new Set<Promise<void>>();

  constructor(
    private readonly run: (signal: AbortSignal) => Promise<void>,
    private readonly appSignal: AbortSignal,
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
        } catch {}
      })
      .finally(() => this.runs.delete(running));
    this.runs.add(running);
    this.current = running;
  }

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

  async settled(): Promise<void> {
    await Promise.all([...this.runs]);
  }
}

function buildResourceGuard(config: AppConfig, supervisor: Supervisor, extraRoots: ReadonlyMap<number, GuardRoot>, commandGate: CommandGate, record: (event: NewEvent) => void): ResourceGuard {
  const coordGid = config.coordUser?.gid;
  const slotUsers = coordGid === undefined ? [] : slotUidsFrom(config.coordSlotUidBase).map((uid) => ({ uid, gid: coordGid }));
  const users = [config.coordUser, ...slotUsers, config.guardedCoordUser, config.prototypeCoordUser, config.chatgptUsers?.codex].filter((user): user is CoordUser => user !== undefined);
  const execs = new Map(users.map((user) => [user.uid, createCoordExec(user)]));
  const ownExec = config.coordUser === undefined && process.getuid?.() !== 0 ? createCoordExec(undefined) : undefined;
  return new ResourceGuard({
    proc: realProcSource,
    limits: async () => {
      const limit = await containerMemoryLimit();
      const cap = memoryCapBytes(config.coordMemoryCapMiB, limit.bytes);
      const explicit = config.coordMemoryCapMiB !== undefined && cap === config.coordMemoryCapMiB * 1024 * 1024;
      return { memoryCapBytes: cap, commandMaxMs: config.commandMaxMinutes * 60_000, memorySource: explicit ? 'explicit' : limit.source };
    },
    roots: () => [...supervisor.commandRoots(), ...extraRoots.values()],
    coordUids: users.map((user) => user.uid),
    ...(config.releaseTestUser === undefined ? {} : { countedUids: [config.releaseTestUser.uid] }),
    selfPid: process.pid,
    notify: async (pid, uid, message) => {
      const exec = execs.get(uid) ?? ownExec;
      if (exec === undefined) throw new Error(`no coordinator user for uid ${uid}`);
      const result = await exec(notifyCommand(pid, message), '/');
      if (result.code !== 0) throw new Error(result.stderr || result.spawnError || 'notify failed');
    },
    record,
    observed: (sample) => commandGate.observe(sample),
  });
}
