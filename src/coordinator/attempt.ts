import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CoordUser } from '../config.js';
import { fallbackArgs } from '../models.js';
import { coordinatorEffort } from './model.js';

export interface ChildProcessLike extends Pick<ChildProcess, 'stdout' | 'stderr' | 'kill' | 'pid'> {
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
}
export interface SpawnClaudeOptions {
  cwd: string;
  env: Record<string, string>;
  user: CoordUser | undefined;
}
export type SpawnClaude = (args: string[], opts: SpawnClaudeOptions) => ChildProcessLike;

export interface ChildExit {
  code: number;
  spawnError: string | undefined;
  stdoutError?: string;
  stderrError?: string;
  stderrTail: string;
}

export const SIGNAL_EXIT_CODE = -1;
const CLAUDE_BINARY = 'claude';
const UNUSED_TOOLS: readonly string[] = [
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'RemoteTrigger',
  'ListAgents', 'SendMessage', 'EnterWorktree', 'ExitWorktree', 'SavePlugin', 'Workflow',
];
export const MAX_STDERR_CHARS = 2_000;

export function buildClaudeArgs(prompt: string, model: string, opts?: { maxBudgetUsd?: number; extraArgs?: readonly string[] }): string[] {
  const setting = { model, effort: coordinatorEffort(model) };
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--model', setting.model, '--effort', setting.effort, ...fallbackArgs(setting.model), '--disallowedTools', UNUSED_TOOLS.join(','), '--strict-mcp-config', ...(opts?.extraArgs ?? [])];
  if (opts?.maxBudgetUsd === undefined) return args;
  return [...args, '--max-budget-usd', String(opts.maxBudgetUsd)];
}

export function claudeSpawnOptions(opts: SpawnClaudeOptions): SpawnOptions {
  const options: SpawnOptions = { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true };
  if (opts.user === undefined) return options;
  return { ...options, uid: opts.user.uid, gid: opts.user.gid };
}

export const spawnClaudeFromPath: SpawnClaude = (args, opts) => spawn(CLAUDE_BINARY, args, claudeSpawnOptions(opts));

export function killProcessGroup(child: ChildProcessLike, signal: NodeJS.Signals): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill(signal);
}

function waitForStdout(child: ChildProcessLike, onLine: (line: string) => void): Promise<string | undefined> {
  if (child.stdout === null) return Promise.resolve(undefined);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', onLine);
  return new Promise((resolve) => {
    lines.on('close', () => resolve(undefined));
    lines.on('error', (error: Error) => {
      killProcessGroup(child, 'SIGKILL');
      resolve(error.message);
    });
  });
}

interface StderrCollector {
  tail: () => string;
  error: () => string | undefined;
}

function collectStderr(child: ChildProcessLike, redact: (text: string) => string): StderrCollector {
  let tail = '';
  let readError: string | undefined;
  child.stderr?.on('data', (chunk: Buffer) => {
    tail = redact(tail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
  });
  child.stderr?.on('error', (error: Error) => {
    readError ??= error.message;
  });
  return { tail: () => tail, error: () => readError };
}

function waitForClose(child: ChildProcessLike): Promise<{ code: number; spawnError: string | undefined }> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number, spawnError: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolve({ code, spawnError });
    };
    child.on('error', (error: Error) => settle(SIGNAL_EXIT_CODE, error.message));
    child.on('close', (code: number | null) => settle(code ?? SIGNAL_EXIT_CODE, undefined));
  });
}

export async function streamChild(
  child: ChildProcessLike,
  onLine: (line: string) => void,
  redact: (text: string) => string,
): Promise<ChildExit> {
  const stderr = collectStderr(child, redact);
  const closed = waitForClose(child);
  const drained = waitForStdout(child, onLine);
  const exit = await closed;
  if (exit.spawnError !== undefined) return { ...exit, stderrTail: stderr.tail() };
  const stdoutError = await drained;
  const stderrError = stderr.error();
  const result: ChildExit = { ...exit, stderrTail: stderr.tail() };
  if (stdoutError !== undefined) result.stdoutError = stdoutError;
  if (stderrError !== undefined) result.stderrError = stderrError;
  return result;
}
