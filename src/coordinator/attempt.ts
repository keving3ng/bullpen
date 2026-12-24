import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CoordUser } from '../config.js';
import { fallbackArgs, isSonnetModel, OPUS_MEDIUM } from '../models.js';
import { coordinatorEffort } from './model.js';

export type ChildProcessLike = Pick<ChildProcess, 'stdout' | 'stderr' | 'kill' | 'on' | 'pid'>;
export interface SpawnClaudeOptions {
  cwd: string;
  env: Record<string, string>;
  /** Run as this uid/gid (needs a root parent); undefined = same user as Bullpen. */
  user: CoordUser | undefined;
}
export type SpawnClaude = (args: string[], opts: SpawnClaudeOptions) => ChildProcessLike;

export interface ChildExit {
  /** Exit code; SIGNAL_EXIT_CODE when the child was killed by a signal or failed to start. */
  code: number;
  spawnError: string | undefined;
  /** BULLPEN-336: set when reading stdout failed; the attempt lost its output and the child was stopped. */
  stdoutError?: string;
  /** BULLPEN-336: set when reading stderr failed; the child was left to finish, since its result comes over stdout. */
  stderrError?: string;
  stderrTail: string;
}

export const SIGNAL_EXIT_CODE = -1;
const CLAUDE_BINARY = 'claude';
const MAX_STDERR_CHARS = 2_000;

/**
 * `model` is the run's model (BULLPEN-71, model.ts). `maxBudgetUsd` caps what this claude process may spend (overflow API-key runs only). `--strict-mcp-config` with no
 * `--mcp-config` (BULLPEN-70): no MCP server from a repo's `.mcp.json` or any settings file is started, so `claude`
 * has no long-lived children and the resource guard's time limit can apply to every command it starts.
 */
export function buildClaudeArgs(prompt: string, model: string, opts?: { maxBudgetUsd?: number; extraArgs?: readonly string[] }): string[] {
  // BULLPEN-173: never a Sonnet run, and the effort always stated. A Sonnet model (say one chosen before this rule)
  // runs on Opus at medium rather than failing the run.
  const setting = isSonnetModel(model) ? OPUS_MEDIUM : { model, effort: coordinatorEffort(model) };
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--model', setting.model, '--effort', setting.effort, ...fallbackArgs(setting.model), '--strict-mcp-config', ...(opts?.extraArgs ?? [])];
  if (opts?.maxBudgetUsd === undefined) return args;
  return [...args, '--max-budget-usd', String(opts.maxBudgetUsd)];
}

/**
 * The exact options handed to spawn: stdin closed so `-p` never waits on it; detached so the
 * coordinator leads its own process group and killProcessGroup reaches its subprocesses; and,
 * when isolation is on, the unprivileged coord uid/gid.
 */
export function claudeSpawnOptions(opts: SpawnClaudeOptions): SpawnOptions {
  const options: SpawnOptions = { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true };
  if (opts.user === undefined) return options;
  return { ...options, uid: opts.user.uid, gid: opts.user.gid };
}

/** Real coordinator spawner: `claude` from PATH. */
export const spawnClaudeFromPath: SpawnClaude = (args, opts) => spawn(CLAUDE_BINARY, args, claudeSpawnOptions(opts));

/** Signals the child's whole process group; falls back to the child alone when it leads no group. */
export function killProcessGroup(child: ChildProcessLike, signal: NodeJS.Signals): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // No such group (not spawned detached, or already gone): signal the child directly.
    }
  }
  child.kill(signal);
}

/**
 * Resolves once stdout is drained, or with the error message when reading it fails (BULLPEN-336). On a read error
 * readline emits 'error' and may never emit 'close', so either ends the wait; the child, whose output is now lost,
 * is stopped so the attempt does not run on unrecorded.
 */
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
  /** The first read error on stderr, if any (BULLPEN-336). */
  error: () => string | undefined;
}

/**
 * Keeps the last MAX_STDERR_CHARS of stderr. A read error is recorded rather than crashing Bullpen; the child is left
 * to finish, because stderr only carries diagnostics and stopping it would throw away a run that may still succeed.
 */
function collectStderr(child: ChildProcessLike, redact: (text: string) => string): StderrCollector {
  let tail = '';
  let readError: string | undefined;
  child.stderr?.on('data', (chunk: Buffer) => {
    // Redact before slicing so the cut can never leave an unmatchable fragment of a secret.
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

/** Streams stdout line by line to `onLine` and resolves once the child has closed and stdout is drained. */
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
