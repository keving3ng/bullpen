import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { firstOfMore } from '../clients/bounded.js';
import type { Bounded } from '../clients/bounded.js';
import type { CoordUser } from '../config.js';
import type { GitRunner } from './worktree.js';

const GIT_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

const NO_HOOKS_ARGS = ['-c', 'core.hooksPath=/dev/null'];
const NO_HOME = '/nonexistent';
const NO_CONFIG_FILE = '/dev/null';

const FIELD_END = '\0';
const FIELD_END_FORMAT = '%x00';

export interface BoundedLogQuery {
  limit: number;
  fields: readonly [string, string];
  options?: readonly string[];
}

export async function boundedLog(readLog: (options: string[]) => Promise<string>, query: BoundedLogQuery): Promise<Bounded<[string, string]>> {
  const { limit, fields, options = [] } = query;
  const values = (await readLog(['-n', String(limit + 1), '-z', `--format=${fields.join(FIELD_END_FORMAT)}`, ...options])).split(FIELD_END);
  const records: Array<[string, string]> = [];
  for (let at = 0; at + 1 < values.length; at += fields.length) records.push([values[at] ?? '', values[at + 1] ?? '']);
  return firstOfMore(records, limit);
}

export interface GitRunnerOptions {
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

export function createGitRunner(options: GitRunnerOptions = {}): GitRunner {
  return (args, cwd, env) =>
    new Promise((resolve) => {
      execFile('git', [...NO_HOOKS_ARGS, ...args], gitExecOptions(cwd, env, options), (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : exitCodeOf(error), stdout: String(stdout), stderr: String(stderr) });
      });
    });
}
