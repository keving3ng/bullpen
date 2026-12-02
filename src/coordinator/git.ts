import { execFile } from 'node:child_process';
import type { GitRunner } from './worktree.js';

const GIT_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  if (process.env['PATH'] !== undefined) env['PATH'] = process.env['PATH'];
  if (process.env['HOME'] !== undefined) env['HOME'] = process.env['HOME'];
  return env;
}

function exitCodeOf(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 1;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : 1;
}

/** Runs `git` with a minimal env (plus any per-call `env`); resolves with the exit code instead of rejecting on failure. */
export function createGitRunner(): GitRunner {
  return (args, cwd, env) =>
    new Promise((resolve) => {
      execFile('git', args, { cwd, env: { ...gitEnv(), ...env }, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES }, (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : exitCodeOf(error), stdout, stderr });
      });
    });
}
