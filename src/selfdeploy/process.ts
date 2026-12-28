import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { ModelSetting } from '../models.js';
import { fastModeOffArgs } from '../runtime-settings.js';
import { buildReviewerEnv, registerReviewerCredentials } from './reviewer-env.js';
import { reviewerArgs, reviewerModels } from './reviewer.js';
import type { ClaudeRunner } from './reviewer.js';
import { reviewerRefusalLine, UNPRICED_REVIEWER_LINE } from './reviewer-billing.js';
import { reviewerUsageLine } from './reviewer-usage.js';
import type { GitRunner } from './run.js';

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const REVIEWER_TIMEOUT_MS = 15 * 60 * 1000;
const REVIEWER_DIR_PREFIX = 'bullpen-reviewer-';

type ReviewerChild = ChildProcessByStdio<Writable, Readable, null>;

export interface GitSettings {
  cwd?: string;
  env?: Record<string, string>;
  globalArgs?: readonly string[];
  signal?: AbortSignal;
}

export function gitRunner(settings: GitSettings = {}): GitRunner {
  const { globalArgs = [], ...options } = settings;
  return (args) => new Promise((resolve, reject) => {
    const onDone = (error: Error | null, stdout: string, stderr: string): void => {
      if (error === null) resolve(stdout.trim());
      else reject(new Error(`git ${args[0] ?? ''} failed: ${stderr.trim()}`, { cause: error }));
    };
    execFile('git', [...globalArgs, ...args], { ...options, maxBuffer: GIT_MAX_BUFFER_BYTES }, onDone);
  });
}

export interface ReviewerSettings {
  source: NodeJS.ProcessEnv;
  register: (value: string) => void;
  signal?: AbortSignal;
  workRoot?: string;
  model?: ModelSetting;
  budgetUsd?: number | undefined;
}

export interface Reviewer {
  run: ClaudeRunner;
  takeUsageLines: () => string[];
}

interface ReviewerExit {
  code: number | null;
  stdout: string;
}

function collectStdout(child: ReviewerChild): Promise<ReviewerExit> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }));
  });
}

function budgetArgs(budgetUsd: number | undefined): string[] {
  return budgetUsd === undefined ? [] : ['--max-budget-usd', String(budgetUsd)];
}

function billingLines(stdout: string): string[] {
  return [reviewerUsageLine(stdout) ?? UNPRICED_REVIEWER_LINE, reviewerRefusalLine(stdout)].filter((line) => line !== undefined);
}

function spawnReviewer(prompt: string, dir: string, settings: ReviewerSettings): Promise<ReviewerExit> {
  const env = buildReviewerEnv(settings.source, dir);
  registerReviewerCredentials(env, settings.register);
  env['CLAUDE_CODE_TMPDIR'] = dir;
  const { signal } = settings;
  const child = spawn('claude', reviewerArgs([...fastModeOffArgs(process.env), ...budgetArgs(settings.budgetUsd)], settings.model), { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: REVIEWER_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  const stdout = collectStdout(child);
  child.stdin.on('error', () => undefined);
  child.stdin.end(prompt);
  return stdout;
}

export function createReviewer(settings: ReviewerSettings): Reviewer {
  const usageLines: string[] = [];
  const run: ClaudeRunner = async (prompt) => {
    const dir = await mkdtemp(join(settings.workRoot ?? tmpdir(), REVIEWER_DIR_PREFIX));
    try {
      const { code, stdout } = await spawnReviewer(prompt, dir, settings);
      usageLines.push(...billingLines(stdout));
      if (code !== 0) throw new Error(`claude exited with ${String(code)}`);
      console.error(`reviewer answered on: ${reviewerModels(stdout).join(', ') || 'unknown'}`);
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { run, takeUsageLines: () => usageLines.splice(0) };
}
