import { spawn } from 'node:child_process';
import { abortAfter } from '../async.js';
import type { CoordUser } from '../config.js';

const PIPE_GRACE_MS = 2000;
const MAX_OUTPUT_CHARS = 100_000;
const SPAWN_FAILED_CODE = 1;

export interface CoordCommand {
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  onStart?: (pid: number) => void;
}

function keepTail(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text;
}

export interface CoordResult {
  code: number;
  output: string;
  signal?: NodeJS.Signals;
}

export function runAsCoord(command: CoordCommand, user: CoordUser | undefined, signal: AbortSignal): Promise<CoordResult> {
  return new Promise((resolve) => {
    const [file, ...rest] = command.args;
    if (file === undefined) {
      resolve({ code: SPAWN_FAILED_CODE, output: 'empty command' });
      return;
    }
    if (signal.aborted) {
      resolve({ code: SPAWN_FAILED_CODE, output: 'stopped before it started' });
      return;
    }
    const ids = user === undefined ? {} : { uid: user.uid, gid: user.gid };
    const child = spawn(file, rest, {
      cwd: command.cwd,
      env: command.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: command.timeoutMs,
      killSignal: 'SIGKILL',
      detached: true,
      ...ids,
    });
    if (child.pid !== undefined) command.onStart?.(child.pid);
    const stop = (): void => killGroup(child.pid);
    signal.addEventListener('abort', stop, { once: true });
    let output = '';
    const collect = (chunk: Buffer): void => {
      output = keepTail(output + chunk.toString('utf8'));
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) =>
      resolve({
        code: SPAWN_FAILED_CODE,
        output: keepTail(`${output}\n${error.message}`),
      }),
    );
    child.on('exit', () => {
      signal.removeEventListener('abort', stop);
      killGroup(child.pid);
      const grace = abortAfter(PIPE_GRACE_MS);
      grace.abort.signal.addEventListener('abort', () => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
      child.on('close', grace.cancel);
    });
    child.on('close', (code, killedBy) => resolve({ code: code ?? SPAWN_FAILED_CODE, output, ...(killedBy === null ? {} : { signal: killedBy }) }));
  });
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}
