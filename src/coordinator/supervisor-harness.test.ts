import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { recordingOwnVersions } from '../store/ticket-versions.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import type { StoredEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { seedDirectiveZero } from '../directives.js';
import type { FailoverCaps } from '../usage/failover.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { AgentRunReport, DeliveryRecord, DispatchRecord, WorkbenchAudit, WorkbenchClient, WorkbenchTicket, TicketBlocker, WorkbenchTaskDetail, WorkbenchComment } from '../clients/workbench.js';
import type { AppConfig, CoordUser, DeliveryMode, GitIdentity, GithubTokenSecretName, ProjectDeploy } from '../config.js';
import type { ChecksView, GitHubPullOpener, GitHubPullReader, PullView } from '../clients/github-pulls.js';
import type { GuardedPushInput, GuardedPushOutcome, SeedBundle, SeedInput } from './guarded-push.js';
import type { ArtifactUpload, ArtifactUploader } from '../clients/workbench-artifacts.js';
import type { RepoProposalInput, RepoProposalOutcome } from './repo-proposal.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { realFsOps } from '../fs-ops.js';
import type { FsOps } from '../fs-ops.js';
import { SecretError } from '../secrets.js';
import type { SecretName } from '../secrets.js';
import type { PacerDecision } from '../usage/pacer.js';
import type { WindowReading } from '../usage/readings.js';
import type { KegMintRequest } from '../clients/keg.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { Supervisor } from './supervisor.js';
import { findAgentRun, insertAgentRun, listStoredAgentRecords, saveAgentRecords } from '../store/agent-runs.js';
import type { RemoteRuntime } from './reporter/remote-attempt.js';
import type { ProjectConfig } from '../config.js';
import type { LineSink } from './line-fold.js';
import { RunCommands } from './run-commands.js';
import { rebuildRun } from './run-rebuild.js';
import { FirstCall } from './first-call.js';
import { OpenToolCalls } from './open-tool-calls.js';
import type { Rebuilt } from './run-rebuild.js';
import { RunUsage } from './run-usage.js';
import { SuiteRuns } from './suite-runs.js';
import type { ChildProcessLike, PushDeployDone, RunSummary, SupervisorDeps } from './supervisor.js';
import type { LiveCheckInput, LiveCheckOutcome } from './live-check.js';
import type { GitRunner } from './worktree.js';
import { createCoordExec, KILL_ALL_COORD_PROCESSES, removeTreeCommand } from './coord-exec.js';
import type { CoordExec } from './coord-exec.js';
import { createUsageRowSink } from '../usage/usage-rows.js';
import { createRunReports } from './run-report.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures');

const FAKE_CLAUDE = join(FIXTURE_DIR, 'fake-claude.mjs');

export const TICKET_ID = 'POUR-7';

export const QUEUE_DISPATCH = { priority: 2, autonomous: true };

export const CEILING_OF_THREE = { daytime: 3, sprint: 3 };

export const CLAIM_TOKEN = 'claim-token-abcdef123';

export const SECRETS: Record<string, string> = {
  'claude-oauth-token': 'claude-oauth-secret-value',
  'github-token': 'github-secret-value-xyz',
  'keg-token-overpour': 'keg-secret-value-overpour',
  'keg-minter-token': 'keg-minter-secret-value-never-to-coordinators',
  'anthropic-overflow-key': 'overflow-api-key-value-123',
  'openrouter-overflow-key': 'openrouter-key-value-456',
  'github-token-infra': 'github-infra-machine-token-value-only-for-overpour',
};

export const BECKWITH_SECRETS: Record<string, string> = {
  'claude-oauth-token-beckwith': 'claude-beckwith-secret-value',
  'github-token-beckwith': 'github-beckwith-read-only-value',
};

export const KEG_CLI_TOKEN = 'github-keg-cli-readonly-token-value-supervisor-only';

export const BRANCH_TOKEN = 'github-side-branch-write-token-value-bullpen-only';

export const MINTED_TOKEN = 'minted-keg-token-value-for-one-run';

export const runTokenValue = (project: string, mint: number): string => `ghs-run-token-${project}-${mint}`;

export const MINTED_ID = 'c'.repeat(64);

const MINTED_EXPIRES = 1_800_000_000;

export const DONE_RESULT = {
  status: 'done',
  summary: 'Added the pour timer',
  evidence: { commit: 'abc123', release_id: 'rel-42', image: 'img@sha256:1', job_id: 'job-9', url: 'https://overpour.example.test/', health: '200 OK' },
};

interface WbCall {
  agent: string;
  method: string;
  args: unknown[];
}

export interface FakeOptions {
  runLimits?: AppConfig['runLimits'];
  overpourDeniedPaths?: string[];
  overpourAuthor?: GitIdentity;
  guardedOutcome?: GuardedPushOutcome;
  onGuardedPush?: () => void | Promise<void>;
  onPushStarted?: () => Promise<void>;
  beforeUpdate?: () => Promise<void>;
  afterUpdate?: () => Promise<void>;
  onComment?: () => Promise<void>;
  writesHeldBundle?: boolean;
  openedPull?: { url: string } | Error;
  overpourDelivery?: DeliveryMode;
  prototypeCoordUser?: CoordUser;
  overpourSideBranch?: boolean;
  overpourPrototype?: string;
  overpourGithubTokenSecret?: GithubTokenSecretName;
  pullViews?: (PullView | Error)[];
  openPulls?: string[] | Error;
  pullChecks?: ChecksView;
  ticketComments?: WorkbenchComment[] | Error;
  directMainCommits?: string[] | Error;
  overpourWorkbenchProject?: string;
  overpourDeploy?: ProjectDeploy;
  overpourKind?: 'code' | 'docs';
  gitResult?: (args: string[]) => { code: number; stdout: string } | undefined;
  failKindFor?: string;
  failUnlinkFor?: string;
  failToolClone?: boolean;
  seedAuthFailFor?: string;
  onGit?: (args: string[], cwd: string) => Promise<void>;
  containerProjects?: string[];
  git?: GitRunner;
  beckwithProjects?: string[] | undefined;
  guardedExec?: CoordExec;
  containerRuns?: (db: DatabaseSync, redactor: Redactor) => RemoteRuntime;
  liveCoordExec?: boolean;
  rootExec?: CoordExec;
  transcripts?: boolean;
  fixture?: string;
  fixtures?: string[];
  result?: unknown;
  rawResult?: string;
  worktreeFiles?: Record<string, Uint8Array>;
  uploadErrors?: (Error | undefined)[];
  askWithImages?: (question: Parameters<NonNullable<SupervisorDeps['askWithImages']>>[0], h: { wbCalls: WbCall[] }) => Promise<string>;
  exit?: number;
  delayMs?: number | number[];
  echo?: string;
  heartbeatError?: number;
  claimFails?: boolean | 'unreachable';
  claimLandsUnanswered?: string;
  claimRecoveryWaitMs?: number;
  onClaimLanded?: () => unknown;
  recordVersions?: boolean;
  onTicketStateRead?: (read: number) => string | undefined;
  auditFails?: boolean;
  onDispatchAudit?: () => void;
  onLiveCheck?: () => void | Promise<void>;
  createTicketFails?: boolean;
  runReports?: AgentRunReport[];
  claimPaused?: boolean;
  heartbeatMs?: number;
  failSecret?: SecretName;
  failSecretAfterReads?: number;
  missingSecrets?: SecretName[];
  kegCliToken?: boolean;
  ignoreSigterm?: boolean;
  claimProjectId?: string;
  ticketLabels?: string[];
  claimLabels?: string[];
  overpourRepo?: string;
  onClaim?: () => unknown;
  getTicketFails?: boolean;
  updateErrors?: number[];
  lostUpdateReply?: boolean;
  releaseErrors?: number[];
  heartbeatDelayMs?: number;
  maxRunMs?: number;
  killGraceMs?: number;
  coordUser?: CoordUser;
  coordSlotUidBase?: number;
  appTokenProjects?: string[];
  repoTokenError?: (mint: number) => Error | undefined;
  runTokenSleep?: SupervisorDeps['runTokenSleep'];
  onSpawn?: (record: SpawnRecord) => void;
  slotRunners?: SupervisorDeps['slotRunners'];
  realUsers?: boolean;
  seed?: SupervisorDeps['guardedSeed'];
  guardedCoordUser?: CoordUser;
  runId?: string;
  plantDirAtToken?: boolean;
  killResult?: Awaited<ReturnType<CoordExec>>;
  onOverflowCap?: SupervisorDeps['onOverflowCap'];
  failoverCaps?: FailoverCaps;
  notify?: SupervisorDeps['notify'];
  liveCheck?: LiveCheckOutcome | null;
  liveCheckOff?: boolean;
  setupTiming?: boolean;
  depsReadier?: SupervisorDeps['depsReadier'];
  pacer?: (db: DatabaseSync) => NonNullable<SupervisorDeps['pacer']>;
  commandGate?: SupervisorDeps['commandGate'];
  onRunEnd?: (run: RunSummary) => void;
  onLateRecovery?: () => void;
  onPushDeployDone?: (deploy: PushDeployDone) => void;
  now?: Date;
  mintError?: Error;
  selfDeployViews?: (SelfDeployStatus | Error)[];
  selfDeployList?: KegSelfDeployRow[] | Error;
  selfDeployGate?: Promise<void>;
  onSelfDeployRead?: (read: number) => void;
  selfDeployRecord?: Record<string, unknown>;
  revokeError?: Error;
  noMinter?: boolean;
  duringMint?: (db: DatabaseSync) => void;
  dispatchHold?: () => string | undefined;
  releaseHold?: () => string | undefined;
  releaseAdmitsShort?: () => boolean;
  recheckGithubCredentials?: () => Promise<void>;
  ticketFields?: Partial<WorkbenchTicket>;
  results?: unknown[];
  citedTickets?: Record<string, Partial<WorkbenchTicket> | Error>;
  openTickets?: WorkbenchTaskDetail[];
  proposalOutcome?: RepoProposalOutcome | Error;
  duringProposal?: () => Promise<void>;
  stderrError?: string;
}

interface MintCall {
  request: KegMintRequest;
  minterToken: string;
}

interface RevokeCall {
  id: string;
  minterToken: string;
}

interface GitCall {
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
  trusted?: boolean;
}

export interface SpawnRecord {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  kegTokenMode: number;
  kegTokenValue: string;
  runDirFiles: Record<string, string>;
  user: CoordUser | undefined;
  pid: number | undefined;
}

interface FsCall {
  op: string;
  path: string;
  mode?: number;
  uid?: number;
  gid?: number;
}

export interface AuditCall {
  kind: 'dispatch' | 'delivery';
  ticket: string;
  claimToken?: string;
  record: DispatchRecord | DeliveryRecord;
}

export interface Harness {
  auditCalls: AuditCall[];
  proposalCalls: (RepoProposalInput & { order: number })[];
  artifactUploads: (ArtifactUpload & { agent: string })[];
  liveChecks: LiveCheckInput[];
  guardedInputs: GuardedPushInput[];
  guardedGitCalls: GitCall[];
  guardedExecCalls: string[][];
  prototypeGitCalls: GitCall[];
  prototypeExecCalls: string[][];
  seedInputs: SeedInput[];
  openCalls: { head: string; title: string; body: string; token: string }[];
  pullReads: { url: string; token: string }[];
  secretReads: Map<string, number>;
  ticketStates: FakeTicketStates;
  selfDeployReads: string[];
  sup: Supervisor;
  restart: () => Supervisor;
  db: DatabaseSync;
  dataDir: string;
  wbCalls: WbCall[];
  spawns: SpawnRecord[];
  gitCalls: GitCall[];
  fsCalls: FsCall[];
  execCalls: string[][];
  rootCalls: string[][];
  mints: MintCall[];
  repoTokenMints: { project: string; minterToken: string }[];
  revokes: RevokeCall[];
  events: () => StoredEvent[];
  runRow: (runId: string) => Record<string, unknown> | undefined;
}

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

export function originRepo(): { dir: string; bundle: string } {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-slot-origin-'));
  const dir = join(root, 'origin');
  const bundle = join(root, 'main.bundle');
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main', dir);
  writeFileSync(join(dir, 'README.md'), 'readme\n');
  git('-C', dir, 'add', '-A');
  git('-C', dir, 'commit', '--quiet', '-m', 'seed');
  git('-C', dir, 'bundle', 'create', '--quiet', bundle, 'refs/heads/main');
  return { dir, bundle };
}

export function seedFrom(bundle: string): (input: SeedInput) => Promise<SeedBundle> {
  return async (input) => {
    const dir = mkdtempSync(join(input.checkParentDir, 'seed-'));
    execFileSync('cp', [bundle, join(dir, 'main.bundle')]);
    return { dir, bundlePath: join(dir, 'main.bundle'), commit: 'a'.repeat(40) };
  };
}

export function makeTicket(): WorkbenchTicket {
  return {
    id: TICKET_ID,
    projectId: 'pour',
    title: 'Add pour timer',
    description: 'Timer',
    acceptance: 'Counts',
    status: 'ready',
    version: 3,
    labels: [],
    priority: 2,
    createdBy: 'human',
  };
}

type FakeTicketStates = Map<string, { status: string; blocker: TicketBlocker | undefined; result?: string; asksForReview?: boolean }>;

export function blockerIn(patch: Record<string, unknown>): TicketBlocker | undefined {
  const blocker = patch['blocker'];
  if (typeof blocker !== 'object' || blocker === null) return undefined;
  const fields = blocker as Record<string, unknown>;
  return { cause: String(fields['cause']), reason: String(fields['reason']) };
}

function requireCompletionAuthority(patch: Record<string, unknown>, claimToken: string | undefined): void {
  if (patch['status'] !== 'done' || claimToken !== undefined || typeof patch['retroactive_reason'] === 'string') return;
  throw new WorkbenchError('Marking a task done needs your active claim on it', 409, 'claim_required_for_done');
}

function fakeWorkbench(calls: WbCall[], options: FakeOptions, states: FakeTicketStates, auditCalls: AuditCall[]): (agent: string) => WorkbenchClient {
  let claimHolder: string | undefined;
  let ticketStateReads = 0;
  return (agent) => {
    const record = (method: string, ...args: unknown[]): void => {
      calls.push({ agent, method, args });
    };
    return {
      async recordUnclaimedDelivery(ticket, delivery) {
        if (options.auditFails === true) throw new WorkbenchError('audit down', 503);
        auditCalls.push({ kind: 'delivery', ticket, record: delivery });
      },
      async listBlocked() {
        record('listBlocked');
        return [];
      },
      async listReady() {
        record('listReady');
        return [];
      },
      async getTicket(id) {
        record('getTicket', id);
        if (options.getTicketFails === true) throw new WorkbenchError('unreachable', 0);
        return { ...makeTicket(), ...options.ticketFields, status: states.get(id)?.status ?? 'in_progress', version: 5, labels: options.ticketLabels ?? [] };
      },
      async createTicket(input) {
        record('createTicket', input);
        if (options.createTicketFails === true) throw new Error('could not file the ticket');
        return makeTicket();
      },
      async updateTicket(id, version, patch, claimToken) {
        record('updateTicket', id, version, patch, claimToken);
        const status = options.updateErrors?.shift();
        if (status !== undefined) throw new WorkbenchError(`update failed ${status}`, status);
        requireCompletionAuthority(patch, claimToken);
        await options.beforeUpdate?.();
        if (typeof patch['status'] === 'string') states.set(id, { status: patch['status'], blocker: blockerIn(patch), ...(typeof patch['result'] === 'string' ? { result: patch['result'] } : {}) });
        await options.afterUpdate?.();
        if (options.lostUpdateReply === true && patch['status'] === 'ready') throw new WorkbenchError('reply lost', 0);
        return makeTicket();
      },
      async claim(id, leaseSeconds, reason) {
        record('claim', id, leaseSeconds, ...(reason === undefined ? [] : [reason]));
        options.onClaim?.();
        if (options.claimLandsUnanswered !== undefined && claimHolder === undefined) {
          claimHolder = options.claimLandsUnanswered === 'self' ? agent : options.claimLandsUnanswered;
          options.onClaimLanded?.();
          throw new WorkbenchError('workbench unreachable: POST /api/tasks/T/claim: The operation was aborted due to timeout', 0, 'unavailable');
        }
        if (claimHolder !== undefined && claimHolder !== agent) throw new WorkbenchError('Task has an active claim', 409);
        if (claimHolder !== undefined && reason === undefined) throw new WorkbenchError('reason is required', 400);
        if (options.claimPaused === true) throw new WorkbenchError('project is paused', 409, 'project_paused');
        if (options.claimFails === true) throw new WorkbenchError('already claimed', 409);
        if (options.claimFails === 'unreachable') throw new WorkbenchError('workbench unreachable: POST /api/tasks/T/claim: The operation was aborted due to timeout', 0, 'unavailable');
        return { claimToken: CLAIM_TOKEN, ticket: { ...makeTicket(), ...options.ticketFields, projectId: options.claimProjectId ?? 'pour', labels: options.claimLabels ?? [] } };
      },
      async heartbeat(id, claimToken) {
        record('heartbeat', id, claimToken);
        if (options.heartbeatDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.heartbeatDelayMs));
        record('heartbeat_done', id);
        if (options.heartbeatError !== undefined) throw new WorkbenchError('lease lost', options.heartbeatError);
      },
      async release(id, claimToken, reason, blocker) {
        record('release', id, claimToken, reason, ...(blocker === undefined ? [] : [blocker]));
        const status = options.releaseErrors?.shift();
        if (status !== undefined) throw new WorkbenchError(`release failed ${status}`, status);
      },
      async comment(id, body) {
        record('comment', id, body);
        await options.onComment?.();
      },
      async createDocument(input) {
        record('createDocument', input);
        return { id: 'doc-1', version: 1, revision: 1 };
      },
      async submitDocument(id, version, revision) {
        record('submitDocument', id);
        return { id, version: version + 1, revision };
      },
      async listProjects() {
        throw new Error('not used');
      },
      async listTasks() {
        record('listTasks');
        return options.openTickets ?? [];
      },
      async listComments(_id: string, limit: number) {
        const comments = options.ticketComments ?? [];
        if (comments instanceof Error) throw comments;
        return limit <= 0 ? [] : comments.slice(-limit);
      },
      async getTicketState(id) {
        record('getTicketState', id);
        const cited = options.citedTickets?.[id];
        if (cited instanceof Error) throw cited;
        if (cited !== undefined) return { ticket: { ...makeTicket(), id, ...cited }, blocker: undefined };
        ticketStateReads += 1;
        claimHolder = options.onTicketStateRead?.(ticketStateReads) ?? claimHolder;
        const state = states.get(id) ?? { status: 'in_progress', blocker: undefined };
        const claim = claimHolder === undefined ? {} : { claimActive: claimHolder !== agent || ticketStateReads === 1, claimOwner: claimHolder };
        const labels = options.ticketLabels === undefined ? {} : { labels: options.ticketLabels };
        return { ticket: { ...makeTicket(), id, status: state.status, version: 5, ...labels }, blocker: state.blocker, ...claim, ...(state.result === undefined ? {} : { result: state.result }), ...(state.asksForReview === true ? { asksForReview: true } : {}) };
      },
    };
  };
}

function makeFakeGit(calls: GitCall[], failToolClone: boolean, onGit: FakeOptions['onGit'], gitResult?: FakeOptions['gitResult'], trusted = false): GitRunner {
  return async (args, cwd, env) => {
    calls.push({ args, cwd, env, ...(trusted ? { trusted } : {}) });
    await onGit?.(args, cwd);
    const scripted = gitResult?.(args);
    if (scripted !== undefined) return { ...scripted, stderr: '' };
    if (failToolClone && args[0] === 'clone' && args[1] === KEG_CLI_REPO) return { code: 128, stdout: '', stderr: 'fatal: repository not found' };
    if (args[0] === 'clone' && args[2] !== undefined) mkdirSync(join(args[2], '.git'), { recursive: true });
    if (args[0] === 'init' && args[1] === '--quiet' && args[2] !== undefined) mkdirSync(join(args[2], '.git'), { recursive: true });
    if (args[0] === 'worktree' && args[1] === 'add' && args[2] === '--detach' && args[3] !== undefined) mkdirSync(args[3], { recursive: true });
    if (args[0] === 'worktree' && args[1] === 'add' && args[2] === '-B' && args[4] !== undefined) mkdirSync(args[4], { recursive: true });
    if (args[0] === 'worktree' && args[1] === 'remove' && args[3] !== undefined) rmSync(args[3], { recursive: true, force: true });
    return { code: 0, stdout: '', stderr: '' };
  };
}

function fixtureEnv(options: FakeOptions, spawnCount = 1): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.fixture !== undefined) env['FAKE_CLAUDE_FIXTURE'] = join(FIXTURE_DIR, options.fixture);
  if (options.result !== undefined) env['FAKE_CLAUDE_RESULT'] = JSON.stringify(options.result);
  if (options.rawResult !== undefined) env['FAKE_CLAUDE_RESULT'] = options.rawResult;
  if (options.exit !== undefined) env['FAKE_CLAUDE_EXIT'] = String(options.exit);
  if (options.delayMs !== undefined) env['FAKE_CLAUDE_DELAY_MS'] = String([options.delayMs].flat().slice(0, spawnCount).at(-1));
  if (options.echo !== undefined) env['FAKE_CLAUDE_ECHO'] = options.echo;
  if (options.ignoreSigterm === true) env['FAKE_CLAUDE_IGNORE_SIGTERM'] = '1';
  return env;
}

function recordingFsOps(calls: FsCall[], failKindFor?: string, failUnlinkFor?: string): FsOps {
  return {
    mkdir: (path, mode) => {
      calls.push({ op: 'mkdir', path, mode });
      realFsOps.mkdir(path, mode);
    },
    chmod: (path, mode) => {
      calls.push({ op: 'chmod', path, mode });
      realFsOps.chmod(path, mode);
    },
    chown: (path, uid, gid) => {
      calls.push({ op: 'chown', path, uid, gid });
    },
    writeNewFile: (path, data, mode) => {
      calls.push({ op: 'writeNewFile', path, mode });
      realFsOps.writeNewFile(path, data, mode);
    },
    mkdirNew: (path, mode) => {
      calls.push({ op: 'mkdirNew', path, mode });
      realFsOps.mkdirNew(path, mode);
    },
    unlink: (path) => {
      calls.push({ op: 'unlink', path });
      if (failUnlinkFor !== undefined && path.includes(failUnlinkFor)) throw new Error('unlink refused');
      realFsOps.unlink(path);
    },
    rmdir: (path) => {
      calls.push({ op: 'rmdir', path });
      realFsOps.rmdir(path);
    },
    kind: (path) => {
      if (failKindFor !== undefined && path.includes(failKindFor)) throw new Error('kind exploded');
      return realFsOps.kind(path);
    },
    listDir: (path) => realFsOps.listDir(path),
    readFile: (path, maxBytes) => realFsOps.readFile(path, maxBytes),
    writeFile: (path, data, mode) => realFsOps.writeFile(path, data, mode),
  };
}

export const KILL_COMMAND = KILL_ALL_COORD_PROCESSES.join(' ');

export const asCommand = (args: string[]): string => args.join(' ');

function recordingCoordExec(calls: string[][], killResult?: Awaited<ReturnType<CoordExec>>): CoordExec {
  const real = createCoordExec(undefined);
  return async (args, cwd, stdin) => {
    calls.push(args);
    if (asCommand(args) === KILL_COMMAND) return killResult ?? { code: 0, stdout: '', stderr: '' };
    return real(args, cwd, stdin);
  };
}

export const kills = (calls: string[][]): number => calls.filter((args) => asCommand(args) === KILL_COMMAND).length;

export const removedAsCoord = (calls: string[][], path: string): boolean => calls.some((args) => asCommand(args) === asCommand(removeTreeCommand(path)));

export const PROTOTYPE_USER = { uid: 1003, gid: 1003 };

export const prototypeHarness = (options: Partial<FakeOptions> = {}): Harness =>
  makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, overpourPrototype: 'films', coordUser: COORD_USER, prototypeCoordUser: PROTOTYPE_USER, ...options });

export const KEG_CLI_REPO = 'https://github.com/keving3ng/jonas-config.git';

export const PROJECT_REPO = 'https://github.com/keving3ng/overpour.git';

export const SELF_DEPLOY_PROJECT_DEPLOY: ProjectDeploy = { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'self-deploy'] };

function filesUnder(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, filesUnder(path));
    else if (entry.isFile()) files[path] = readFileSync(path, 'utf8');
  }
  return files;
}

const orThrow = <T>(answer: T | Error): T => {
  if (answer instanceof Error) throw answer;
  return answer;
};

export function makeHarness(options: FakeOptions): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-sup-'));
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const config: AppConfig = {
    dataDir,
    workbenchUrl: 'http://workbench.test',
    kegUrl: 'http://keg.test',
    kegCliRepo: KEG_CLI_REPO,
    baoAddr: 'http://bao.test',
    baoRoleId: 'role',
    baoSecretIdFile: '/x',
    telegramOwnerId: 1,
    gitIdentity: { name: 'Test Committer', email: 'committer@example.invalid' },
    coordUser: options.coordUser,
    ...(options.coordSlotUidBase === undefined ? {} : { coordSlotUidBase: options.coordSlotUidBase }),
    ...(options.appTokenProjects === undefined ? {} : { appTokenProjects: options.appTokenProjects }),
    guardedCoordUser: options.guardedCoordUser,
    prototypeCoordUser: options.prototypeCoordUser,
    screenshotUser: undefined,
    screenshots: false, screenshotDiffRoutes: false, liveCheck: options.liveCheckOff !== true, actThenTell: false, capture: false, decisionQueue: false, credentialProbe: false, setupTiming: options.setupTiming === true, depsUser: undefined, depCache: options.depsReadier !== undefined, ticketPriority: false, usageTarget: false, usageOverride: false, runtimeSettings: false, trustedStarts: false, liveCheckProjects: false, allowUnisolated: false,
    apiCreditKeyId: undefined,
    failoverCaps: options.failoverCaps ?? { apiCreditMonthlyUsd: 0, openrouterMonthlyUsd: 0 },
    tz: 'America/Toronto',
    heartbeatMinutes: 30,
    rotationWrites: false,
    canaryMaxAgeDays: 7,
    runLimits: options.runLimits ?? { daytime: 1, sprint: 1 },
    coordMemoryCapMiB: undefined,
    commandMaxMinutes: 45,
    blogSchedule: undefined,
    factoryPhase: 'early',
    leonAdvisor: false,
    shadow: { functions: [], dailyTokenCap: 300_000 },
    blogPublishUrl: undefined,
    boardroomUrl: undefined,
    publicUrl: 'https://bullpen.example.test',
    sttUrl: 'http://stt',
    webClientNets: [],
    trustedProxies: [],
    blogPrivateTerms: [],
    publicProjects: [],
    selfTrustedCreators: [],
    reroute: { mode: 'off', agents: [] },
    ...(options.containerProjects === undefined ? {} : { containerProjects: options.containerProjects }),
    ...(options.beckwithProjects === undefined ? {} : { beckwithProjects: options.beckwithProjects }),
    projects: [
      {
        name: 'overpour',
        kind: options.overpourKind ?? 'code', workbenchProject: options.overpourWorkbenchProject ?? 'pour',
        repo: options.overpourRepo ?? PROJECT_REPO,
        testCommand: ['npm', 'run', 'build'],
        deploy: options.overpourDeploy ?? { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'homelab:deploy'] },
        healthUrl: 'https://overpour.example.test/',
        ...(options.overpourDelivery === undefined ? {} : { deliveryMode: options.overpourDelivery }),
        ...(options.overpourGithubTokenSecret === undefined ? {} : { githubTokenSecret: options.overpourGithubTokenSecret }),
        ...(options.overpourDeniedPaths === undefined ? {} : { deniedPaths: options.overpourDeniedPaths }),
        ...(options.overpourAuthor === undefined ? {} : { author: options.overpourAuthor }),
        ...(options.overpourPrototype === undefined ? {} : { prototype: options.overpourPrototype }),
        ...(options.overpourSideBranch === true ? { sideBranch: true as const } : {}),
      },
      {
        name: 'second',
        kind: 'code', workbenchProject: 'pour',
        repo: 'https://github.com/keving3ng/second.git',
        testCommand: ['npm', 'test'],
        deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] },
        healthUrl: 'https://second.invalid/',
      },
    ],
  };
  const wbCalls: WbCall[] = [];
  const ticketStates: FakeTicketStates = new Map();
  const auditCalls: AuditCall[] = [];
  const fakeWb = fakeWorkbench(wbCalls, options, ticketStates, auditCalls);
  const spawns: SpawnRecord[] = [];
  const gitCalls: GitCall[] = [];
  const fsCalls: FsCall[] = [];
  const execCalls: string[][] = [];
  const rootCalls: string[][] = [];
  const recordingRootExec: CoordExec = async (args) => {
    rootCalls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  const spawnClaude = (args: string[], opts: { cwd: string; env: Record<string, string>; user: CoordUser | undefined }): ChildProcessLike => {
    const tokenFile = opts.env['KEG_TOKEN_FILE'] ?? '';
    const recordFile = opts.env['BULLPEN_SELF_DEPLOY_FILE'];
    if (options.selfDeployRecord !== undefined && recordFile !== undefined) writeFileSync(recordFile, JSON.stringify(options.selfDeployRecord));
    const record: SpawnRecord = {
      args,
      cwd: opts.cwd,
      env: opts.env,
      kegTokenMode: statSync(tokenFile).mode & 0o777,
      kegTokenValue: readFileSync(tokenFile, 'utf8'),
      runDirFiles: filesUnder(dirname(tokenFile)),
      user: opts.user,
      pid: undefined,
    };
    spawns.push(record);
    options.onSpawn?.(record);
    for (const [path, bytes] of Object.entries(options.worktreeFiles ?? {})) writeFileSync(join(opts.cwd, path), bytes);
    if (options.plantDirAtToken === true) {
      rmSync(tokenFile);
      mkdirSync(join(tokenFile, 'inside'), { recursive: true });
    }
    const result = options.results?.[Math.min(spawns.length, options.results.length) - 1];
    const fixture = options.fixtures?.[Math.min(spawns.length, options.fixtures.length) - 1] ?? options.fixture;
    const spawnOptions = { ...options, fixture };
    const child = spawn(process.execPath, [FAKE_CLAUDE], {
      cwd: opts.cwd,
      env: { ...opts.env, ...fixtureEnv(result === undefined ? spawnOptions : { ...spawnOptions, result }, spawns.length) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      ...(options.realUsers === true && opts.user !== undefined ? { uid: opts.user.uid, gid: opts.user.gid } : {}),
    });
    record.pid = child.pid;
    if (options.stderrError !== undefined) child.stderr.destroy(new Error(options.stderrError));
    return child;
  };
  const secretReads = new Map<string, number>();
  const mints: MintCall[] = [];
  const revokes: RevokeCall[] = [];
  const repoTokenMints: Harness['repoTokenMints'] = [];
  const kegMinter: NonNullable<SupervisorDeps['kegMinter']> = {
    mintCredential: async (request, minterToken) => {
      mints.push({ request, minterToken });
      options.duringMint?.(db);
      if (options.mintError !== undefined) throw options.mintError;
      return { token: MINTED_TOKEN, id: MINTED_ID, expires: MINTED_EXPIRES };
    },
    mintRepoToken: async (project, minterToken) => {
      repoTokenMints.push({ project, minterToken });
      const refused = options.repoTokenError?.(repoTokenMints.length);
      if (refused !== undefined) throw refused;
      return { token: runTokenValue(project, repoTokenMints.length), expiresAt: new Date((options.now ?? new Date('2026-12-01T12:00:00Z')).getTime() + 3_600_000) };
    },
    revokeCredential: async (id, minterToken) => {
      revokes.push({ id, minterToken });
      if (options.revokeError !== undefined) throw options.revokeError;
    },
  };
  const selfDeployReads: string[] = [];
  const kegSelfDeploys = {
    getSelfDeploy: async (id: string, minterToken: string): Promise<SelfDeployStatus> => {
      selfDeployReads.push(`${id}:${minterToken}`);
      options.onSelfDeployRead?.(selfDeployReads.length);
      await options.selfDeployGate;
      const views = options.selfDeployViews ?? [];
      const view = views[Math.min(selfDeployReads.length - 1, views.length - 1)];
      if (view === undefined) throw new Error('no self-deploy view');
      if (view instanceof Error) throw view;
      return view;
    },
    listSelfDeploys: async (): Promise<KegSelfDeployRow[]> => orThrow(options.selfDeployList ?? []),
  };
  const pullReads: { url: string; token: string }[] = [];
  const githubPulls: GitHubPullReader = {
    readPull: async (ref, token) => {
      pullReads.push({ url: `${ref.slug.owner}/${ref.slug.repo}#${ref.number}`, token });
      const views = options.pullViews ?? [];
      const view = views[Math.min(pullReads.length - 1, views.length - 1)];
      if (view === undefined) throw new Error('no pull view');
      if (view instanceof Error) throw view;
      return view;
    },
    readChecks: async () => options.pullChecks ?? { failed: [] },
    directMainCommits: async () => {
      const answer = options.directMainCommits ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    openPullUrls: async () => orThrow(options.openPulls ?? []),
  };
  const guardedInputs: GuardedPushInput[] = [];
  const guardedPush = async (input: GuardedPushInput): Promise<GuardedPushOutcome> => {
    guardedInputs.push(input);
    await options.onGuardedPush?.();
    try {
      input.beforePush?.({ commit: 'e'.repeat(40), base: MAIN_BEFORE, count: 1 });
    } catch (error) {
      return { kind: 'failed', message: String(error), commit: CHECKED };
    }
    await options.onPushStarted?.();
    if (options.writesHeldBundle === true && input.heldBundlePath !== undefined) {
      mkdirSync(dirname(input.heldBundlePath), { recursive: true });
      writeFileSync(input.heldBundlePath, 'bundle');
    }
    return options.guardedOutcome ?? { kind: 'pushed', commit: 'e'.repeat(40), base: MAIN_BEFORE, paths: ['src/a.ts'] };
  };
  const seedInputs: SeedInput[] = [];
  const guardedSeed = async (input: SeedInput): Promise<SeedBundle> => {
    seedInputs.push(input);
    if (options.failToolClone === true && input.repoUrl === KEG_CLI_REPO) throw new Error('git fetch of main failed (exit 128): fatal: repository not found');
    if (input.repoUrl === options.seedAuthFailFor) throw new Error('git fetch of main failed (exit 128): remote: Invalid username or token. Password authentication is not supported');
    const dir = mkdtempSync(join(input.checkParentDir, 'seed-'));
    const bundlePath = join(dir, 'main.bundle');
    writeFileSync(bundlePath, 'fake bundle of main');
    return { dir, bundlePath, commit: MAIN_BEFORE };
  };
  const guardedGitCalls: GitCall[] = [];
  const guardedExecCalls: string[][] = [];
  const prototypeGitCalls: GitCall[] = [];
  const prototypeExecCalls: string[][] = [];
  const openCalls: Harness['openCalls'] = [];
  const githubPullOpener: GitHubPullOpener = {
    open: async (_slug, head, title, body, token) => {
      openCalls.push({ head, title, body, token });
      const answer = options.openedPull ?? { url: 'https://github.com/keving3ng/overpour/pull/12' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const proposalCalls: Harness['proposalCalls'] = [];
  const artifactUploads: Harness['artifactUploads'] = [];
  const artifacts = (agent: string): ArtifactUploader => async (artifact) => {
    artifactUploads.push({ ...artifact, agent });
    const refused = options.uploadErrors?.[artifactUploads.length - 1];
    if (refused !== undefined) throw refused;
    return { id: `ART-${artifactUploads.length}` };
  };
  const fileProposal = async (input: RepoProposalInput): Promise<RepoProposalOutcome> => {
    proposalCalls.push({ ...input, order: guardedInputs.length });
    await options.duringProposal?.();
    const answer = options.proposalOutcome ?? { kind: 'filed', docId: 'doc-1', review: true, commit: 'f'.repeat(40), blob: 'b'.repeat(40), pictures: 0, pictureProblems: [] };
    if (answer instanceof Error) throw answer;
    if (answer.kind === 'filed') await input.workbench.createDocument({ projectId: input.projectId, kind: 'proposal', title: input.request.title, content: 'doc' });
    return answer;
  };
  const liveChecks: LiveCheckInput[] = [];
  const audit: WorkbenchAudit = {
    async recordDispatch(ticket, record) {
      if (options.auditFails === true) throw new WorkbenchError('audit down', 503);
      auditCalls.push({ kind: 'dispatch', ticket, record });
      options.onDispatchAudit?.();
    },
    async recordDelivery(ticket, claimToken, record) {
      if (options.auditFails === true) throw new WorkbenchError('audit down', 503);
      auditCalls.push({ kind: 'delivery', ticket, claimToken, record });
    },
  };
  const liveCheck: NonNullable<SupervisorDeps['liveCheck']> = {
    captureBefore: async () => undefined,
    verify: async (input) => {
      liveChecks.push(input);
      await options.onLiveCheck?.();
      return options.liveCheck ?? { kind: 'pass', note: 'Independent live check: passed.' };
    },
    discard: () => undefined,
  };
  const outbox = createWorkbenchOutbox();
  const runReports = createRunReports({
    db, outbox, now: () => options.now ?? new Date('2026-12-01T12:00:00Z'),
    onError: (message) => { throw new Error(message); },
    reporter: () => ({ report: async (report) => { options.runReports?.push(report); } }),
  });
  const redactor = new Redactor();
  const containerRuns = options.containerRuns?.(db, redactor);
  const startSupervisor = (): Supervisor => new Supervisor({
    ...(containerRuns === undefined ? {} : { containerRuns }),
    ...(options.liveCheck === null ? {} : { liveCheck }),
    guardedPush,
    guardedSeed: options.seed ?? guardedSeed,
    ...(options.realUsers === true ? {} : { slotRunners: options.slotRunners ?? (() => ({ git: makeFakeGit(gitCalls, false, options.onGit, options.gitResult), exec: recordingCoordExec(execCalls, options.killResult) })) }),
    fileProposal,
    documentDigest: { add: async () => undefined },
    artifacts,
    ...(options.askWithImages === undefined ? {} : { askWithImages: (question) => options.askWithImages?.(question, { wbCalls }) ?? Promise.reject(new Error('no answer')) }),
    guardedGit: makeFakeGit(guardedGitCalls, false, options.onGit, options.gitResult),
    guardedExec: options.guardedExec ?? recordingCoordExec(guardedExecCalls, options.killResult),
    prototypeGit: makeFakeGit(prototypeGitCalls, false, options.onGit, options.gitResult),
    prototypeExec: recordingCoordExec(prototypeExecCalls, options.killResult),
    prototypeRepoToken: async () => 'repo-token',
    githubPullOpener,
    db,
    redactor,
    config,
    workbench: options.recordVersions === true ? (agent: string) => recordingOwnVersions(fakeWb(agent), db, () => new Date()) : fakeWb,
    audit: () => audit,
    runReports,
    usageRows: createUsageRowSink({ db, outbox, poster: undefined }),
    getSecret: async (name: SecretName) => {
      const reads = (secretReads.get(name) ?? 0) + 1;
      secretReads.set(name, reads);
      if (options.missingSecrets?.includes(name) === true) throw new SecretError('vault_secret_missing', name);
      if (name === 'github-keg-cli-token' && options.kegCliToken !== true && options.failSecret !== name) throw new SecretError('vault_secret_missing', name);
      if (name === 'github-keg-cli-token' && options.failSecret !== name) return KEG_CLI_TOKEN;
      if (name === options.failSecret && reads > (options.failSecretAfterReads ?? 0)) throw new Error(`secret ${name}: vault_unavailable`);
      if (name === 'github-token-infra-branches') return BRANCH_TOKEN;
      return SECRETS[name] ?? BECKWITH_SECRETS[name] ?? 'unknown-secret-value';
    },
    git: options.git ?? makeFakeGit(gitCalls, options.failToolClone === true, options.onGit, options.gitResult),
    trustedGit: makeFakeGit(gitCalls, false, options.onGit, options.gitResult, true),
    spawnClaude,
    now: () => options.now ?? new Date('2026-12-01T12:00:00Z'),
    heartbeatMs: options.heartbeatMs ?? 60_000,
    maxRunMs: options.maxRunMs ?? 60_000,
    killGraceMs: options.killGraceMs ?? 2_000,
    finalizeBackoffMs: 1,
    claimRecoveryWaitMs: options.claimRecoveryWaitMs ?? 0,
    firstRenewRetryMs: 1,
    fsOps: options.realUsers === true ? realFsOps : recordingFsOps(fsCalls, options.failKindFor, options.failUnlinkFor),
    rootExec: options.realUsers === true ? createCoordExec(undefined) : options.rootExec ?? recordingRootExec,
    coordExec: options.realUsers === true ? createCoordExec(options.coordUser) : options.liveCoordExec === true ? createCoordExec(undefined) : recordingCoordExec(execCalls, options.killResult),
    ...(options.runId === undefined ? {} : { runId: () => options.runId ?? '' }),
    ...(options.pacer === undefined ? {} : { pacer: options.pacer(db) }),
    ...(options.commandGate === undefined ? {} : { commandGate: options.commandGate }),
    ...(options.onRunEnd === undefined ? {} : { onRunEnd: options.onRunEnd }),
    ...(options.onLateRecovery === undefined ? {} : { onLateRecovery: options.onLateRecovery }),
    ...(options.onPushDeployDone === undefined ? {} : { onPushDeployDone: options.onPushDeployDone }),
    ...(options.onOverflowCap === undefined ? {} : { onOverflowCap: options.onOverflowCap }),
    ...(options.notify === undefined ? {} : { notify: options.notify }),
    ...(options.depsReadier === undefined ? {} : { depsReadier: options.depsReadier }),
    ...(options.runTokenSleep === undefined ? {} : { runTokenSleep: options.runTokenSleep }),
    ...(options.transcripts === true ? { transcriptsDir: join(dataDir, 'transcripts') } : {}),
    ...(options.noMinter === true ? {} : { kegMinter }),
    ...(options.selfDeployViews === undefined && options.selfDeployList === undefined ? {} : { kegSelfDeploys }),
    ...(options.pullViews === undefined && options.openPulls === undefined ? {} : { githubPulls }),
    ...(options.dispatchHold === undefined ? {} : { dispatchHold: options.dispatchHold }),
    ...(options.releaseHold === undefined ? {} : { releaseHold: options.releaseHold }),
    ...(options.releaseAdmitsShort === undefined ? {} : { releaseAdmitsShort: options.releaseAdmitsShort }),
    ...(options.recheckGithubCredentials === undefined ? {} : { recheckGithubCredentials: options.recheckGithubCredentials }),
  });
  return {
    proposalCalls,
    artifactUploads,
    liveChecks,
    auditCalls,
    guardedInputs,
    guardedGitCalls,
    guardedExecCalls,
    prototypeGitCalls,
    prototypeExecCalls,
    seedInputs,
    openCalls,
    pullReads,
    secretReads,
    sup: startSupervisor(),
    restart: startSupervisor,
    db,
    dataDir,
    wbCalls,
    spawns,
    gitCalls,
    fsCalls,
    execCalls,
    rootCalls,
    mints,
    repoTokenMints,
    revokes,
    selfDeployReads,
    ticketStates,
    events: () => listEvents(db, 0, 1000),
    runRow: (runId) => db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined,
  };
}

export async function dispatchAndWait(h: Harness, autonomous = true): Promise<string> {
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous });
  assert.equal(guard.ok, true);
  const runId = guard.runId ?? '';
  const keepProcessAlive = setInterval(() => undefined, 1_000);
  try {
    await h.sup.whenIdle(runId);
  } finally {
    clearInterval(keepProcessAlive);
  }
  return runId;
}

export const kinds = (events: StoredEvent[]): string[] => events.map((e) => e.kind);

export const writes = (calls: WbCall[]): WbCall[] => calls.filter((c) => ['updateTicket', 'release'].includes(c.method));

export const laterBy = (seconds: number): Date => new Date(Date.parse('2026-12-01T12:00:00Z') + seconds * 1000);

export const COORD_USER: CoordUser = { uid: 1001, gid: 1001 };

export async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const DAYTIME = new Date('2026-12-01T17:00:00Z');

interface RecordingPacer {
  pacer: NonNullable<SupervisorDeps['pacer']>;
  admitted: { priority: number; activeRuns: number }[];
  observed: WindowReading[][];
  limitHits: (number | undefined)[];
}

export function recordingPacer(decision: PacerDecision, limitReached = true): RecordingPacer {
  const record: RecordingPacer = {
    admitted: [],
    observed: [],
    limitHits: [],
    pacer: {
      admit: async (input) => {
        record.admitted.push(input);
        return decision;
      },
      observe: (readings) => {
        record.observed.push(readings);
      },
      onLimitHit: (resetsAt) => {
        record.limitHits.push(resetsAt);
      },
      limitReached: () => limitReached,
    },
  };
  return record;
}

export const PAUSED: PacerDecision = { allow: false, band: 'daytime', reason: 'usage_paused', retryAt: 1796200120 };

export const API_CREDIT_ONLY: FailoverCaps = { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 0 };

let earlierRuns = 0;

export function insertOverflowCost(db: DatabaseSync, at: Date, costUsd: number, provider?: 'openrouter'): void {
  earlierRuns += 1;
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)")
    .run(at.toISOString(), JSON.stringify({ runId: `earlier-run-${earlierRuns}`, costUsd, ...(provider === undefined ? {} : { provider }) }));
}

export const MINT_PATH: FakeOptions = { missingSecrets: ['keg-token-overpour'] };

export const DEACTIVATE_DURING_MINT = (db: DatabaseSync): void => {
  db.prepare('UPDATE directives SET active = 0 WHERE id <> 0').run();
};

export const SELF_DEPLOY_ID = 'd'.repeat(32);

export const SELF_DEPLOY_SHA = 'e'.repeat(40);

export const SELF_CREDENTIAL_ID = 'f'.repeat(64);

const SELF_DEPLOY_CREATED_AT = Date.parse('2026-12-01T12:00:00Z');

export const OLD_RUN_TICKET = 'POUR-3';

export function selfDeployView(state: string, extra: Partial<SelfDeployStatus> = {}): SelfDeployStatus {
  return {
    id: SELF_DEPLOY_ID, state, workbench_task_id: OLD_RUN_TICKET, commit_sha: SELF_DEPLOY_SHA, created_at: SELF_DEPLOY_CREATED_AT,
    release_id: null, watch_result: null, watch_reason: null, error: null, code: null, ...extra,
  };
}

export const succeededView = (ticket: string, release = 'rel-77'): SelfDeployStatus =>
  selfDeployView('succeeded', { workbench_task_id: ticket, release_id: release, watch_result: 'passed' });

export function recordFor(ticket: string): Record<string, unknown> {
  return { self_deploy_id: SELF_DEPLOY_ID, ticket, commit_sha: SELF_DEPLOY_SHA };
}

export function insertSelfDeployRun(h: Harness, recorded: boolean): string {
  const worktree = join(h.dataDir, 'repos', `overpour--${OLD_RUN_TICKET}`);
  mkdirSync(worktree, { recursive: true });
  h.db
    .prepare(
      "INSERT INTO runs (id, project, ticket, directive, status, claim_token, worktree, started_at, keg_credential_id) VALUES ('old-run', 'overpour', ?, 0, 'running', ?, ?, '2026-11-30T00:00:00Z', ?)",
    )
    .run(OLD_RUN_TICKET, CLAIM_TOKEN, worktree, SELF_CREDENTIAL_ID);
  if (!recorded) return worktree;
  const runDir = join(h.dataDir, 'run', 'old-run');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'self-deploy.json'), JSON.stringify(recordFor(OLD_RUN_TICKET)));
  writeFileSync(join(runDir, 'keg-token'), 'coordinator-token');
  return worktree;
}

export const SELF_DEPLOY_OPTIONS: FakeOptions = { overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY, missingSecrets: ['keg-token-bullpen'] };

export function selfHarness(options: FakeOptions): Harness {
  return makeHarness({ ...SELF_DEPLOY_OPTIONS, ...options });
}

export function patchOf(h: Harness): Record<string, unknown> | undefined {
  return h.wbCalls.find((c) => c.method === 'updateTicket')?.args[2] as Record<string, unknown> | undefined;
}

export function blockerOf(h: Harness): Record<string, unknown> | undefined {
  return patchOf(h)?.['blocker'] as Record<string, unknown> | undefined;
}

export const PROTECTED_RUN = { overpourWorkbenchProject: 'bench', claimProjectId: 'bench', fixture: 'stream-ok.jsonl', result: DONE_RESULT };

export function rawDiff(paths: string[]): string {
  return paths.map((path) => `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0${path}\0`).join('');
}

export const DOCS_BASE = 'base0000';

export const DOCS_HEAD = 'head1111';

export function finalTicketWrite(h: Harness): WbCall | undefined {
  return writes(h.wbCalls).filter((call) => call.method === 'updateTicket').at(-1);
}

export const PR_URL = 'https://github.com/keving3ng/overpour/pull/12';

export const PR_DONE_RESULT = {
  status: 'done',
  summary: 'Opened the pour timer PR',
  evidence: { commit: 'f'.repeat(40), release_id: 'f'.repeat(40), url: PR_URL, health: 'pr opened' },
};

export function pullView(overrides: Partial<PullView> = {}): PullView {
  return {
    state: 'open',
    merged: false,
    mergeCommitSha: undefined,
    headRef: `bullpen/${TICKET_ID}`,
    headSha: 'f'.repeat(40),
    headRepo: 'keving3ng/overpour',
    baseRef: 'main',
    baseRepo: 'keving3ng/overpour',
    ...overrides,
  };
}

export const MAIN_BEFORE = '1'.repeat(40);

export function mainListing(heads: string[]): (args: string[]) => { code: number; stdout: string } | undefined {
  let listed = 0;
  return (args) => {
    if (args[0] !== 'ls-remote') return undefined;
    const head = heads[Math.min(listed, heads.length - 1)] ?? MAIN_BEFORE;
    listed += 1;
    return { code: 0, stdout: `${head}\tHEAD\n${head}\trefs/heads/main\n` };
  };
}

export function prHarness(options: Partial<FakeOptions> = {}): Harness {
  return makeHarness({
    gitResult: mainListing([MAIN_BEFORE]),
    fixture: 'stream-ok.jsonl',
    result: PR_DONE_RESULT,
    overpourDeploy: { kind: 'none' },
    overpourDelivery: 'pr',
    pullViews: [pullView()],
    ...options,
  });
}

export const patches = (h: Harness): Record<string, unknown>[] =>
  h.wbCalls.filter((c) => c.method === 'updateTicket').map((c) => c.args[2] as Record<string, unknown>);

export const DENIED = ['services/vaultctl/**', '.github/**', 'CLAUDE.md'];

export const GUARDED_USER: CoordUser = { uid: 1002, gid: 1002 };

export const CHECKED = 'e'.repeat(40);

export const COMMITTED_RESULT = {
  status: 'done',
  summary: 'Changed the pour config',
  evidence: { commit: CHECKED, release_id: CHECKED, health: 'committed, Bullpen pushes' },
};

export function deniedOptions(options: Partial<FakeOptions> = {}): FakeOptions {
  return {
    fixture: 'stream-ok.jsonl',
    result: COMMITTED_RESULT,
    overpourDeploy: { kind: 'push' },
    overpourDeniedPaths: DENIED,
    coordUser: COORD_USER,
    guardedCoordUser: GUARDED_USER,
    ...options,
  };
}

export function deniedHarness(options: Partial<FakeOptions> = {}): Harness {
  return makeHarness(deniedOptions(options));
}

export const lastBlocker = (h: Harness): Record<string, unknown> => (patches(h).at(-1)?.['blocker'] ?? {}) as Record<string, unknown>;

export async function dispatchRunning(h: Harness): Promise<string> {
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
  await waitFor(() => h.spawns.length === 1 && h.sup.runActivity()[0]?.ending === false);
  return guard.runId ?? '';
}

export const HAIKU_BLOCKED = { status: 'blocked', summary: 'stuck', evidence: {}, blocker_reason: 'tests fail and I cannot see why' };

export const PROPOSAL = { path: 'docs/specs/idea.md', title: 'Idea to prototype' };

export const BLOCKED_RESULT = { status: 'blocked', summary: 'Design written', blocker_reason: 'Kevin must review the design', evidence: {} };

export interface RecordedRun {
  h: Harness;
  runId: string;
  records: string[][];
  project?: Partial<ProjectConfig>;
}

export const STUCK_RESULT = { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'tests fail and I cannot see why' };

export const CHEAPER = { ticketFields: { implementationModel: 'haiku' } };

const SAVED_TABLES = ['run_state', 'run_attempts', 'run_facts', 'run_messages'] as const;

export function fixtureRecords(fixture: string, code: number): string[] {
  const lines = readFileSync(join(FIXTURE_DIR, fixture), 'utf8').split('\n').filter((line) => line.length > 0);
  const bodies = [...lines.map((text) => ({ kind: 'line', text })), { kind: 'exit', code, stderrTail: '' }];
  return bodies.map((body, index) => JSON.stringify({ ...body, seq: index + 1 }));
}

export function savedUpTo(run: RecordedRun, attempt: number, records: number, keepDecision = false): DatabaseSync {
  const db = openDatabase(':memory:');
  for (const table of SAVED_TABLES) {
    for (const row of run.h.db.prepare(`SELECT * FROM ${table} WHERE run_id = ?`).all(run.runId)) {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((column) => row[column] ?? null));
    }
  }
  if (!keepDecision) db.prepare("DELETE FROM run_facts WHERE name = 'coordinatorDecision'").run();
  db.prepare('DELETE FROM run_attempts WHERE attempt > ?').run(attempt);
  if (records < (run.records[attempt - 1]?.length ?? 0)) db.prepare('UPDATE run_attempts SET result = NULL WHERE attempt = ?').run(attempt);
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'overpour', ?, 0, 'running', ?)").run(run.runId, TICKET_ID, '2026-12-01T12:00:00.000Z');
  saveRecords(db, run, attempt, records);
  return db;
}

export function saveRecords(db: DatabaseSync, run: RecordedRun, attempt: number, through: number): void {
  for (const [index, lines] of run.records.slice(0, attempt).entries()) {
    const agentRunId = `agent-${index + 1}`;
    if (findAgentRun(db, agentRunId) === undefined) insertAgentRun(db, agentRunId, 'sha256:image', new Date(0));
    const saved = listStoredAgentRecords(db, agentRunId).length;
    const upTo = index + 1 === attempt ? through : lines.length;
    const records = lines.slice(saved, upTo).map((json, offset) => ({ seq: saved + offset + 1, json }));
    saveAgentRecords(db, agentRunId, { records, ackedThrough: upTo, exited: upTo === lines.length, receivedAt: new Date(0) });
  }
}

export function rebuildSaved(db: DatabaseSync, run: RecordedRun): Rebuilt {
  const redactor = new Redactor();
  const now = (): Date => new Date('2026-12-01T12:00:00Z');
  const project: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: PROJECT_REPO, testCommand: ['npm', 'run', 'build'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'homelab:deploy'] }, ...run.project };
  const usageRows = createUsageRowSink({ db, outbox: createWorkbenchOutbox(), poster: undefined, now });
  const sink: LineSink = {
    event: (event) => { appendEvent(db, redactor, { actor: 'rebuild', kind: event.kind, payload: event.payload }); },
    notice: (kind, payload) => { appendEvent(db, redactor, { actor: 'rebuild', kind, payload }); },
    visualEdit: () => {},
    readings: () => {},
    checkpoint: () => {},
  };
  const input = {
    context: { runId: run.runId, project, activeRuns: 1 },
    rules: { ticketId: TICKET_ID, acceptsCause: false, redeploys: false, waitersOn: () => [] },
    targetFor: (budgetUsd: number | undefined) => ({
      lastOutputAtMs: 0, lastMilestone: undefined, lastCommand: undefined, deployCommandsSeen: 0, visualSwitch: undefined, outputCutShort: false,
      commands: new RunCommands(), suiteRuns: new SuiteRuns(), toolCalls: new OpenToolCalls(), firstCall: new FirstCall(), usage: new RunUsage({ db, usageRows, now }, { runId: run.runId, ticketId: TICKET_ID, budgetUsd }),
    }),
    agentRunOf: (attempt: number) => findAgentRun(db, `agent-${attempt}`)?.id,
    resultLeftOnDisk: () => undefined,
  };
  return rebuildRun({ db, redactor, now }, input, sink);
}

export function asSaved(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}
