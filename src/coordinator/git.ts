import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import type { CoordUser } from '../config.js';
import type { GitRunner } from './worktree.js';

const GIT_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/** Hooks never run for supervisor git: a coordinator could have planted them in the shared clone. */
const NO_HOOKS_ARGS = ['-c', 'core.hooksPath=/dev/null'];
/** Under isolation git gets no HOME and no global/system config a coordinator could have written. */
const NO_HOME = '/nonexistent';
const NO_CONFIG_FILE = '/dev/null';

export interface GitRunnerOptions {
  /** Run git as this uid/gid (needs a root parent); undefined = same user as Bullpen. */
  user?: CoordUser;
}

function gitEnv(isolated: boolean): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  if (process.env['PATH'] !== undefined) env['PATH'] = process.env['PATH'];
  if (isolated) {
    env['HOME'] = NO_HOME;
    env['GIT_CONFIG_GLOBAL'] = NO_CONFIG_FILE;
    env['GIT_CONFIG_NOSYSTEM'] = '1';
    return env;
  }
  if (process.env['HOME'] !== undefined) env['HOME'] = process.env['HOME'];
  return env;
}

/** The exact options handed to execFile: minimal env plus `extraEnv`, and the coord uid/gid when configured. */
export function gitExecOptions(cwd: string, extraEnv: Record<string, string> | undefined, options: GitRunnerOptions): ExecFileOptions {
  const execOptions: ExecFileOptions = {
    cwd,
    env: { ...gitEnv(options.user !== undefined), ...extraEnv },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER_BYTES,
  };
  if (options.user === undefined) return execOptions;
  return { ...execOptions, uid: options.user.uid, gid: options.user.gid };
}

function exitCodeOf(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 1;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : 1;
}

/** Runs `git -c core.hooksPath=/dev/null` with a minimal env (plus any per-call `env`); resolves with the exit code instead of rejecting. */
export function createGitRunner(options: GitRunnerOptions = {}): GitRunner {
  return (args, cwd, env) =>
    new Promise((resolve) => {
      execFile('git', [...NO_HOOKS_ARGS, ...args], gitExecOptions(cwd, env, options), (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : exitCodeOf(error), stdout: String(stdout), stderr: String(stderr) });
      });
    });
}
