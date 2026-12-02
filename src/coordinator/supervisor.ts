import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig, ProjectConfig } from '../config.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { checkDispatch, getDirective } from '../directives.js';
import type { Directive, GuardResult } from '../directives.js';
import type { SecretName } from '../secrets.js';
import { appendEvent } from '../store/events.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { buildClaudeArgs, SIGNAL_EXIT_CODE, streamChild } from './attempt.js';
import type { ChildProcessLike, SpawnClaude } from './attempt.js';
import { buildRunEnv } from './env.js';
import { coordinatorAgent, kegTokenFileFor, repoDirFor, runPaths } from './paths.js';
import type { RunPaths } from './paths.js';
import { buildCoordinatorPrompt } from './prompt.js';
import { readResult } from './result.js';
import type { CoordinatorResult } from './result.js';
import { OutcomeTracker, parseStreamLine } from './stream.js';
import type { RunOutcome } from './stream.js';
import { prepareWorktree, removeWorktree } from './worktree.js';
import type { GitRunner } from './worktree.js';

export type { ChildProcessLike } from './attempt.js';

export interface RunSummary {
  runId: string;
  project: string;
  ticket: string;
  directiveId: number;
  status: string;
  startedAt: string;
}

export interface SupervisorDeps {
  db: DatabaseSync;
  redactor: Redactor;
  config: AppConfig;
  workbench: (agent: string) => WorkbenchClient;
  getSecret: (name: SecretName) => Promise<string>;
  git: GitRunner;
  spawnClaude: SpawnClaude;
  now: () => Date;
  heartbeatMs: number;
  runId?: () => string;
}

const LEASE_SECONDS = 1800;
const MAX_ATTEMPTS = 2;
const SUPERVISOR_ACTOR = 'bullpen';
const SHUTDOWN_REASON = 'shutdown';
const NO_RESULT_REASON = 'coordinator produced no valid result';
const LIMIT_RELEASE_REASON = 'Claude usage limit reached; returning to Ready';
const INTERRUPTED_RELEASE_REASON = 'Bullpen restarted; coordinator run interrupted';
const HTTP_CONFLICT = 409;
const TOKEN_FILE_MODE = 0o600;
const TICKET_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

type Termination = { kind: 'lost_claim' } | { kind: 'stopped'; reason: string } | { kind: 'shutdown' };

type Decision =
  | { kind: 'done'; result: CoordinatorResult }
  | { kind: 'blocked'; reason: string }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'setup_failed'; message: string }
  | Termination;

interface ActiveRun {
  runId: string;
  project: ProjectConfig;
  ticketId: string;
  directive: Directive;
  agent: string;
  startedAt: string;
  wb: WorkbenchClient;
  paths: RunPaths;
  claimToken: string;
  ticket: WorkbenchTicket | undefined;
  child: ChildProcessLike | undefined;
  heartbeatInFlight: boolean;
  termination: Termination | undefined;
  messages: string[];
  finished: Promise<void>;
}

interface RunningRow {
  id: string;
  project: string;
  ticket: string;
  claim_token: string | null;
  worktree: string | null;
}

const FINAL_STATUS: Record<Exclude<Decision['kind'], 'shutdown'>, string> = {
  done: 'done',
  blocked: 'blocked',
  limit_hit: 'released',
  setup_failed: 'released',
  lost_claim: 'lost_claim',
  stopped: 'stopped',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDoneResult(result: CoordinatorResult): string {
  return `${result.summary}\n\nEvidence: ${JSON.stringify(result.evidence)}`;
}

function blockerFor(reason: string): Record<string, unknown> {
  return {
    cause: 'verification',
    reason,
    resolution: { owner: 'agent', action: 'Leon reviews' },
  };
}

function decisionFromResult(result: CoordinatorResult | undefined): Decision {
  if (result === undefined) return { kind: 'blocked', reason: NO_RESULT_REASON };
  if (result.status === 'done') return { kind: 'done', result };
  return { kind: 'blocked', reason: result.blocker_reason ?? result.summary };
}

export class Supervisor {
  private readonly active = new Map<string, ActiveRun>();
  private readonly nextRunId: () => string;

  constructor(private readonly deps: SupervisorDeps) {
    this.nextRunId = deps.runId ?? randomUUID;
  }

  async dispatch(input: { project: string; ticket: string; directiveId: number | undefined }): Promise<GuardResult & { runId?: string }> {
    if (!TICKET_ID_PATTERN.test(input.ticket)) throw new Error(`invalid ticket id: ${input.ticket}`);
    const knownProjects = this.deps.config.projects.map((project) => project.name);
    const guard = checkDispatch(this.deps.db, { ...input, knownProjects });
    if (!guard.ok) {
      this.event('refused', {
        project: input.project,
        ticket: input.ticket,
        payload: { reason: guard.reason },
      });
      return guard;
    }
    // R9: no await between checkDispatch and the runs INSERT in startRun.
    const run = this.startRun(this.projectNamed(input.project), input.ticket, this.directiveFor(guard.directiveId));
    return { ...guard, runId: run.runId };
  }

  async stop(runId: string, reason: string): Promise<void> {
    const run = this.requireRun(runId);
    this.terminate(run, reason === SHUTDOWN_REASON ? { kind: 'shutdown' } : { kind: 'stopped', reason });
    await run.finished;
  }

  async message(runId: string, text: string): Promise<void> {
    const run = this.requireRun(runId);
    this.runEvent(run, 'answer', { runId, text });
    run.messages.push(text);
  }

  async reconcileOnStartup(): Promise<void> {
    const rows = this.deps.db
      .prepare("SELECT id, project, ticket, claim_token, worktree FROM runs WHERE status = 'running'")
      .all() as unknown as RunningRow[];
    for (const row of rows) await this.reconcileRow(row);
  }

  activeRuns(): RunSummary[] {
    return [...this.active.values()].map((run) => ({
      runId: run.runId,
      project: run.project.name,
      ticket: run.ticketId,
      directiveId: run.directive.id,
      status: 'running',
      startedAt: run.startedAt,
    }));
  }

  /** Resolves when the run has fully finished (or immediately for unknown runs). For tests and shutdown. */
  async whenIdle(runId: string): Promise<void> {
    await this.active.get(runId)?.finished;
  }

  // ---- lifecycle -------------------------------------------------------------------------------

  private startRun(project: ProjectConfig, ticketId: string, directive: Directive): ActiveRun {
    const runId = this.nextRunId();
    const paths = runPaths(this.deps.config.dataDir, project.name, ticketId, runId);
    const startedAt = this.deps.now().toISOString();
    this.deps.db
      .prepare("INSERT INTO runs (id, project, ticket, directive, status, worktree, started_at) VALUES (?, ?, ?, ?, 'running', ?, ?)")
      .run(runId, project.name, ticketId, directive.id, paths.worktreeDir, startedAt);
    const agent = coordinatorAgent(project.name, ticketId);
    const run: ActiveRun = {
      runId,
      project,
      ticketId,
      directive,
      agent,
      startedAt,
      paths,
      wb: this.deps.workbench(agent),
      claimToken: '',
      ticket: undefined,
      child: undefined,
      heartbeatInFlight: false,
      termination: undefined,
      messages: [],
      finished: Promise.resolve(),
    };
    this.active.set(runId, run);
    this.runEvent(run, 'dispatch', { runId });
    this.runEvent(run, 'run_start', { runId });
    run.finished = this.execute(run);
    return run;
  }

  private async execute(run: ActiveRun): Promise<void> {
    try {
      if (await this.claim(run)) await this.workClaimed(run);
    } catch (error) {
      this.runEvent(run, 'error', {
        runId: run.runId,
        message: `supervisor failure: ${errorMessage(error)}`,
      });
    } finally {
      this.active.delete(run.runId);
    }
  }

  private async claim(run: ActiveRun): Promise<boolean> {
    try {
      const claimed = await run.wb.claim(run.ticketId, LEASE_SECONDS);
      run.claimToken = claimed.claimToken;
      run.ticket = claimed.ticket;
      this.deps.db.prepare('UPDATE runs SET claim_token = ? WHERE id = ?').run(claimed.claimToken, run.runId);
      return true;
    } catch (error) {
      this.runEvent(run, 'error', {
        runId: run.runId,
        message: `claim failed: ${errorMessage(error)}`,
      });
      this.endRow(run.runId, 'ended', 'claim_failed');
      this.runEvent(run, 'run_end', {
        runId: run.runId,
        status: 'ended',
        outcome: 'claim_failed',
      });
      return false;
    }
  }

  private async workClaimed(run: ActiveRun): Promise<void> {
    const heartbeat = setInterval(() => void this.beat(run), this.deps.heartbeatMs);
    heartbeat.unref();
    let decision: Decision;
    try {
      decision = await this.runCoordinator(run);
    } catch (error) {
      decision = run.termination ?? {
        kind: 'setup_failed',
        message: errorMessage(error),
      };
    } finally {
      clearInterval(heartbeat);
    }
    await this.finish(run, decision);
  }

  private async runCoordinator(run: ActiveRun): Promise<Decision> {
    const env = await this.prepareRun(run);
    let lastError = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (run.termination !== undefined) return run.termination;
      rmSync(run.paths.resultFile, { force: true });
      const outcome = await this.runAttempt(run, env);
      if (run.termination !== undefined) return run.termination;
      if (outcome.kind === 'limit_hit') return { kind: 'limit_hit', resetsAt: outcome.resetsAt };
      if (outcome.kind === 'ok') return decisionFromResult(readResult(run.paths.resultFile));
      lastError = outcome.message;
      this.runEvent(run, 'error', {
        runId: run.runId,
        attempt,
        message: outcome.message,
      });
    }
    return {
      kind: 'blocked',
      reason: `coordinator failed after ${MAX_ATTEMPTS} attempts: ${lastError}`,
    };
  }

  /** Reads secrets, writes the keg token file, prepares the worktree; returns the coordinator env. */
  private async prepareRun(run: ActiveRun): Promise<Record<string, string>> {
    const claudeToken = await this.secret('claude-oauth-token');
    const githubToken = await this.secret('github-token');
    const kegToken = await this.secret(`keg-token-${run.project.kegService}`);
    mkdirSync(run.paths.runDir, { recursive: true });
    writeFileSync(run.paths.kegTokenFile, kegToken, { mode: TOKEN_FILE_MODE });
    chmodSync(run.paths.kegTokenFile, TOKEN_FILE_MODE);
    await prepareWorktree(this.deps.git, run.paths.repoDir, run.paths.worktreeDir, run.ticketId, run.project.repo);
    return buildRunEnv({
      claudeToken,
      githubToken,
      kegUrl: this.deps.config.kegUrl,
      kegConnectIp: this.deps.config.kegConnectIp,
      kegTokenFile: run.paths.kegTokenFile,
      agent: run.agent,
      ticketId: run.ticketId,
      resultFile: run.paths.resultFile,
      processEnv: process.env,
    });
  }

  private async runAttempt(run: ActiveRun, env: Record<string, string>): Promise<RunOutcome> {
    const ticket = run.ticket ?? (await run.wb.getTicket(run.ticketId));
    const child = this.deps.spawnClaude(buildClaudeArgs(this.promptFor(run, ticket)), { cwd: run.paths.worktreeDir, env });
    run.child = child;
    this.deps.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(child.pid ?? null, run.runId);
    const tracker = new OutcomeTracker();
    const exit = await streamChild(
      child,
      (line) => this.recordLine(run, tracker, line),
      (text) => this.deps.redactor.redact(text),
    );
    run.child = undefined;
    if (exit.spawnError !== undefined)
      return {
        kind: 'error',
        message: `could not start claude: ${exit.spawnError}`,
      };
    const outcome = tracker.outcome(exit.code);
    if (exit.code !== 0 && exit.code !== SIGNAL_EXIT_CODE && exit.stderrTail !== '') {
      this.runEvent(run, 'error', {
        runId: run.runId,
        message: 'claude stderr',
        stderr: exit.stderrTail,
      });
    }
    return outcome;
  }

  private promptFor(run: ActiveRun, ticket: WorkbenchTicket): string {
    const prompt = buildCoordinatorPrompt(ticket, run.project, run.directive);
    if (run.messages.length === 0) return prompt;
    return `${prompt}\n## Messages from Kevin since your last attempt\n${run.messages.map((text) => `- ${text}`).join('\n')}\n`;
  }

  private recordLine(run: ActiveRun, tracker: OutcomeTracker, line: string): void {
    if (line.trim() === '') return;
    const commands = {
      testCommand: run.project.testCommand,
      deployCommand: run.project.deployCommand,
    };
    // Redact before parsing: the parser truncates, and a truncated secret could no longer be matched by appendEvent.
    const safeLine = this.deps.redactor.redact(line);
    const parsed = parseStreamLine(safeLine, commands);
    const inferred = tracker.observe(parsed, safeLine);
    for (const event of [...parsed.events, ...inferred]) {
      this.event(event.kind, {
        actor: run.agent,
        project: run.project.name,
        ticket: run.ticketId,
        directive: run.directive.id,
        payload: event.payload,
      });
    }
  }

  private async beat(run: ActiveRun): Promise<void> {
    if (run.heartbeatInFlight || run.termination !== undefined) return;
    run.heartbeatInFlight = true;
    try {
      await run.wb.heartbeat(run.ticketId, run.claimToken);
    } catch (error) {
      if (error instanceof WorkbenchError && error.status === HTTP_CONFLICT) {
        this.terminate(run, { kind: 'lost_claim' });
        return;
      }
      this.runEvent(run, 'error', {
        runId: run.runId,
        message: `heartbeat failed: ${errorMessage(error)}`,
      });
    } finally {
      run.heartbeatInFlight = false;
    }
  }

  /** The only path besides finish() that affects a run: records why it ends and kills the child. */
  private terminate(run: ActiveRun, termination: Termination): void {
    if (run.termination !== undefined) return;
    run.termination = termination;
    run.child?.kill('SIGTERM');
  }

  // ---- finalize --------------------------------------------------------------------------------

  /** Order: Workbench write → outcome event → run_end → token file → worktree → final status. */
  private async finish(run: ActiveRun, decision: Decision): Promise<void> {
    try {
      await this.writeWorkbench(run, decision);
      this.outcomeEvent(run, decision);
    } finally {
      await this.cleanup(run, decision);
    }
  }

  private async writeWorkbench(run: ActiveRun, decision: Decision): Promise<void> {
    try {
      await this.applyToWorkbench(run, decision);
    } catch (error) {
      this.runEvent(run, 'error', {
        runId: run.runId,
        message: `workbench finalize failed: ${errorMessage(error)}`,
      });
    }
  }

  private async applyToWorkbench(run: ActiveRun, decision: Decision): Promise<void> {
    const { wb, ticketId, claimToken } = run;
    if (decision.kind === 'done' || decision.kind === 'blocked') {
      const version = (await wb.getTicket(ticketId)).version;
      const patch =
        decision.kind === 'done'
          ? { status: 'done', result: formatDoneResult(decision.result) }
          : { status: 'blocked', blocker: blockerFor(decision.reason) };
      await wb.updateTicket(ticketId, version, patch, claimToken);
      return;
    }
    if (decision.kind === 'limit_hit') await wb.release(ticketId, claimToken, LIMIT_RELEASE_REASON);
    if (decision.kind === 'setup_failed') await wb.release(ticketId, claimToken, `Bullpen could not start the coordinator: ${decision.message}`);
    if (decision.kind === 'stopped') await wb.release(ticketId, claimToken, decision.reason);
  }

  private outcomeEvent(run: ActiveRun, decision: Decision): void {
    const runId = run.runId;
    if (decision.kind === 'done')
      this.runEvent(run, 'done', {
        runId,
        summary: decision.result.summary,
        evidence: decision.result.evidence,
      });
    if (decision.kind === 'blocked') this.runEvent(run, 'blocked', { runId, reason: decision.reason });
    if (decision.kind === 'limit_hit')
      this.runEvent(run, 'usage_pause', {
        runId,
        resetsAt: decision.resetsAt ?? null,
      });
    if (decision.kind === 'setup_failed')
      this.runEvent(run, 'error', {
        runId,
        message: `setup failed: ${decision.message}`,
      });
    if (decision.kind === 'lost_claim')
      this.runEvent(run, 'error', {
        runId,
        message: 'Workbench lease lost; coordinator killed',
      });
  }

  private async cleanup(run: ActiveRun, decision: Decision): Promise<void> {
    rmSync(run.paths.kegTokenFile, { force: true });
    // Shutdown leaves the row 'running' and the worktree in place for reconcileOnStartup.
    if (decision.kind === 'shutdown') return;
    const status = FINAL_STATUS[decision.kind];
    this.runEvent(run, 'run_end', {
      runId: run.runId,
      status,
      outcome: decision.kind,
    });
    await this.removeWorktreeLogged(run.project.name, run.ticketId, run.paths.worktreeDir, run.runId);
    this.endRow(run.runId, status, decision.kind);
  }

  private async reconcileRow(row: RunningRow): Promise<void> {
    const runId = row.id;
    const context = { project: row.project, ticket: row.ticket };
    this.endRow(runId, 'interrupted', 'interrupted');
    if (row.claim_token !== null) {
      try {
        await this.deps.workbench(coordinatorAgent(row.project, row.ticket)).release(row.ticket, row.claim_token, INTERRUPTED_RELEASE_REASON);
      } catch (error) {
        this.event('error', {
          ...context,
          payload: {
            runId,
            message: `release after restart failed: ${errorMessage(error)}`,
          },
        });
      }
    }
    rmSync(kegTokenFileFor(this.deps.config.dataDir, runId), { force: true });
    if (row.worktree !== null) await this.removeWorktreeLogged(row.project, row.ticket, row.worktree, runId);
    this.event('run_end', {
      ...context,
      payload: { runId, status: 'interrupted', outcome: 'interrupted' },
    });
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private async removeWorktreeLogged(project: string, ticketId: string, worktreeDir: string, runId: string): Promise<void> {
    try {
      await removeWorktree(this.deps.git, repoDirFor(this.deps.config.dataDir, project), worktreeDir, ticketId);
    } catch (error) {
      this.event('error', {
        project,
        ticket: ticketId,
        payload: {
          runId,
          message: `worktree removal failed: ${errorMessage(error)}`,
        },
      });
    }
  }

  private async secret(name: SecretName): Promise<string> {
    const value = await this.deps.getSecret(name);
    this.deps.redactor.register(value);
    return value;
  }

  private endRow(runId: string, status: string, outcome: string): void {
    this.deps.db
      .prepare('UPDATE runs SET status = ?, outcome = ?, ended_at = ? WHERE id = ?')
      .run(status, outcome, this.deps.now().toISOString(), runId);
  }

  private runEvent(run: ActiveRun, kind: EventKind, payload: Record<string, unknown>): void {
    this.event(kind, {
      project: run.project.name,
      ticket: run.ticketId,
      directive: run.directive.id,
      payload,
    });
  }

  private event(
    kind: EventKind,
    fields: {
      actor?: string;
      project?: string;
      ticket?: string;
      directive?: number;
      payload: Record<string, unknown>;
    },
  ): void {
    appendEvent(this.deps.db, this.deps.redactor, {
      actor: fields.actor ?? SUPERVISOR_ACTOR,
      kind,
      ...fields,
    });
  }

  private requireRun(runId: string): ActiveRun {
    const run = this.active.get(runId);
    if (run === undefined) throw new Error(`no active run ${runId}`);
    return run;
  }

  private projectNamed(name: string): ProjectConfig {
    const project = this.deps.config.projects.find((candidate) => candidate.name === name);
    if (project === undefined) throw new Error(`project ${name} passed the dispatch guard but is not configured`);
    return project;
  }

  private directiveFor(id: number): Directive {
    const directive = getDirective(this.deps.db, id);
    if (directive === undefined) throw new Error(`directive ${id} passed the dispatch guard but does not exist`);
    return directive;
  }
}
