import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

export type ChildProcessLike = Pick<ChildProcess, 'stdout' | 'stderr' | 'kill' | 'on' | 'pid'>;
export type SpawnClaude = (args: string[], opts: { cwd: string; env: Record<string, string> }) => ChildProcessLike;

export interface ChildExit {
  /** Exit code; SIGNAL_EXIT_CODE when the child was killed by a signal or failed to start. */
  code: number;
  spawnError: string | undefined;
  stderrTail: string;
}

export const SIGNAL_EXIT_CODE = -1;
const CLAUDE_BINARY = 'claude';
const MAX_STDERR_CHARS = 2_000;

export function buildClaudeArgs(prompt: string): string[] {
  return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--model', 'opus'];
}

/**
 * Real coordinator spawner: `claude` from PATH, stdin closed so `-p` never waits on it.
 * Detached so the coordinator leads its own process group and killProcessGroup reaches its subprocesses.
 */
export const spawnClaudeFromPath: SpawnClaude = (args, opts) =>
  spawn(CLAUDE_BINARY, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });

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

function waitForStdout(child: ChildProcessLike, onLine: (line: string) => void): Promise<void> {
  if (child.stdout === null) return Promise.resolve();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', onLine);
  return new Promise((resolve) => lines.on('close', () => resolve()));
}

function collectStderr(child: ChildProcessLike, redact: (text: string) => string): () => string {
  let tail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    // Redact before slicing so the cut can never leave an unmatchable fragment of a secret.
    tail = redact(tail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
  });
  return () => tail;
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
  const stderrTail = collectStderr(child, redact);
  const closed = waitForClose(child);
  const drained = waitForStdout(child, onLine);
  const exit = await closed;
  if (exit.spawnError === undefined) await drained;
  return { ...exit, stderrTail: stderrTail() };
}
