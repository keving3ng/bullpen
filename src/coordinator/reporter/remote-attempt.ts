import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { sleep } from '../../async.js';
import { errorMessage } from '../../errors.js';
import { SIGNAL_EXIT_CODE } from '../attempt.js';
import type { ChildProcessLike, SpawnClaudeOptions } from '../attempt.js';
import type { Job } from './contract.js';
import type { Files, Workspace } from './files.js';
import type { AgentIntake, AgentRun } from './intake.js';

const PROMPT_FLAG = '-p';
const READ_ATTEMPTS = 30;
const AGENT_COMMAND = 'claude';
const SECRET_NAMES: ReadonlySet<string> = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_TOKEN']);
const PLAIN_NAMES: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE', 'BULLPEN_RUNTIME_SETTINGS', 'BULLPEN_TICKET_TITLE', 'BULLPEN_TICKET_ACCEPTANCE',
  'BULLPEN_WORKBENCH_READ_URL', 'WORKBENCH_TASK_ID', 'KEG_URL', 'KEG_AGENT',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
]);
const PLAIN_NUMBERED_NAME = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/;
const HOST_PATH_NAMES: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'KEG_TOKEN_FILE', 'BULLPEN_SELF_DEPLOY_FILE', 'BULLPEN_RESULT_FILE',
  'BULLPEN_MEMORY_PROJECT', 'BULLPEN_MEMORY_SHARED', 'BULLPEN_REVIEWER_AUTH_FILE', 'TMPDIR',
]);

export interface RemoteRuntime {
  intake: Pick<AgentIntake, 'queueRun' | 'stopRun' | 'readRun'> & Partial<Pick<AgentIntake, 'readyPollAt'>>;
  now: () => number;
  pollMs: number;
  queueWaitMs: number;
  stopConfirmMs: number;
}

export interface RemoteHooks {
  onStarted: () => void;
  onNeverStarted: (reason: string) => void;
  onFiles: (files: Files) => void;
  onUnconfirmed: (reason: string) => void;
  confirmWaitMs: () => number;
}

function isPlain(name: string): boolean {
  return PLAIN_NAMES.has(name) || PLAIN_NUMBERED_NAME.test(name);
}

export function containerJob(args: readonly string[], env: Record<string, string>): Job {
  const [flag, prompt, ...rest] = args;
  if (flag !== PROMPT_FLAG || prompt === undefined) throw new Error('the coordinator arguments do not start with the prompt');
  const job: Job = { command: AGENT_COMMAND, args: [PROMPT_FLAG, ...rest], prompt, env: {}, secretEnv: {} };
  for (const [name, value] of Object.entries(env)) {
    if (HOST_PATH_NAMES.has(name)) continue;
    const plain = value === '' || (isPlain(name) && !SECRET_NAMES.has(name));
    if (plain) job.env[name] = value;
    else job.secretEnv[name] = value;
  }
  return job;
}

class RemoteAttempt {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly events = new EventEmitter();
  private readonly queuedAt: number;
  private readThrough = 0;
  private started = false;
  private settled = false;
  private confirmBy = Number.POSITIVE_INFINITY;
  private neverStartedReason: string | undefined;
  private stopWanted = false;
  private failedReads = 0;

  constructor(private readonly runtime: RemoteRuntime, private readonly runId: string, private readonly hooks: RemoteHooks) {
    this.queuedAt = runtime.now();
    void this.watch();
  }

  private async watch(): Promise<void> {
    while (!this.settled) {
      await sleep(this.runtime.pollMs);
      this.poll();
    }
  }

  kill(): boolean {
    if (this.settled) return false;
    this.requestStop();
    setImmediate(() => this.poll());
    return true;
  }

  private requestStop(): void {
    this.confirmBy = Math.min(this.confirmBy, this.runtime.now() + this.hooks.confirmWaitMs());
    this.stopWanted = true;
    this.sendStop();
  }

  private sendStop(): void {
    try {
      this.runtime.intake.stopRun(this.runId);
      this.stopWanted = false;
    } catch (error) {
      this.stderr.write(`could not ask the container to stop: ${errorMessage(error)}\n`);
    }
  }

  private poll(): void {
    if (this.settled) return;
    try {
      if (this.stopWanted) this.sendStop();
      this.follow();
      this.failedReads = 0;
    } catch (error) {
      this.failedReads += 1;
      if (this.failedReads < READ_ATTEMPTS) return;
      this.abandon(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private abandon(failure: Error): void {
    this.requestStop();
    this.reportUnconfirmed(`Bullpen could not follow the run: ${failure.message}`);
    this.fail(failure);
  }

  private reportUnconfirmed(reason: string): void {
    try {
      this.hooks.onUnconfirmed(reason);
    } catch (error) {
      this.stderr.write(`could not record that the container is unconfirmed: ${errorMessage(error)}\n`);
    }
  }

  private follow(): void {
    const run = this.runtime.intake.readRun(this.runId, this.readThrough);
    if (run === undefined) throw new Error(`agent run ${this.runId} is not saved`);
    this.noticeStart(run);
    this.forward(run);
    if (this.settled) return;
    if (run.lostReason !== undefined) return this.lose(this.neverStartedReason ?? run.lostReason);
    if (this.runtime.now() >= this.confirmBy) return this.giveUp();
    const waited = this.runtime.now() - this.queuedAt;
    if (!this.started && this.neverStartedReason === undefined && waited >= this.runtime.queueWaitMs) {
      this.neverStartedReason = `no container started within ${this.runtime.queueWaitMs} ms`;
      this.requestStop();
    }
  }

  private giveUp(): void {
    const reason = 'the container did not confirm in time that it had ended';
    this.reportUnconfirmed(reason);
    this.stderr.write(reason);
    this.finish(SIGNAL_EXIT_CODE);
  }

  private noticeStart(run: AgentRun): void {
    if (this.started || !run.started) return;
    this.started = true;
    this.hooks.onStarted();
  }

  private forward(run: AgentRun): void {
    for (const record of run.records) {
      this.readThrough = record.seq;
      if (record.kind === 'line') {
        this.stdout.write(`${record.text}\n`);
        continue;
      }
      this.stderr.write(record.stderrTail);
      if (record.files !== undefined) this.hooks.onFiles(record.files);
      if (record.spawnError !== undefined) return this.fail(new Error(record.spawnError));
      if (record.stderrError !== undefined) this.stderr.emit('error', new Error(record.stderrError));
      if (record.stdoutError !== undefined) this.stdout.destroy(new Error(record.stdoutError));
      return this.finish(record.code);
    }
  }

  private lose(reason: string): void {
    if (!this.started) this.hooks.onNeverStarted(reason);
    this.stderr.write(reason);
    this.finish(SIGNAL_EXIT_CODE);
  }

  private fail(error: Error): void {
    this.events.emit('error', error);
    this.finish(SIGNAL_EXIT_CODE);
  }

  private finish(code: number): void {
    if (this.settled) return;
    this.settled = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.events.emit('close', code));
  }
}

export function followRemoteRun(runtime: RemoteRuntime, runId: string, hooks: RemoteHooks): ChildProcessLike {
  const attempt = new RemoteAttempt(runtime, runId, hooks);
  return Object.assign(attempt.events, { stdout: attempt.stdout, stderr: attempt.stderr, kill: () => attempt.kill() });
}

export interface RemoteAttemptInput {
  args: string[];
  opts: SpawnClaudeOptions;
  workspace?: Workspace;
  placement?: { target: string; takesCommits: boolean; job: (job: Job) => Job } | undefined;
}

export function spawnRemoteClaude(runtime: RemoteRuntime, runId: string, hooks: RemoteHooks, { args, opts, workspace, placement }: RemoteAttemptInput): ChildProcessLike {
  const job = { ...containerJob(args, opts.env), ...(workspace === undefined ? {} : { workspace }) };
  if (placement === undefined) runtime.intake.queueRun(runId, undefined, job);
  else runtime.intake.queueRun(runId, undefined, placement.job(job), placement.target, placement.takesCommits);
  return followRemoteRun(runtime, runId, hooks);
}
