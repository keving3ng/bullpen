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
import type { ReviewerReport } from './reviewer-billing.js';
import { createReviewerTally } from './reviewer-tally.js';
import type { ReviewerSlot } from './reviewer-tally.js';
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
  report: () => ReviewerReport;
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

function spawnReviewer(prompt: string, dir: string, settings: ReviewerSettings, slot: ReviewerSlot): Promise<ReviewerExit> {
  const env = buildReviewerEnv(settings.source, dir);
  registerReviewerCredentials(env, settings.register);
  env['CLAUDE_CODE_TMPDIR'] = dir;
  const { signal } = settings;
  const child = spawn('claude', reviewerArgs([...fastModeOffArgs(process.env), ...budgetArgs(slot.shareUsd)], settings.model), { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: REVIEWER_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  if (child.pid === undefined) slot.neverStarted();
  const exit = collectStdout(child);
  child.stdin.on('error', () => undefined);
  child.stdin.end(prompt);
  return exit;
}

function oneAtATime(run: ClaudeRunner): ClaudeRunner {
  let earlier: Promise<unknown> = Promise.resolve();
  return (prompt) => {
    const next = Promise.allSettled([earlier]).then(() => run(prompt));
    earlier = next;
    return next;
  };
}

export function createReviewer(settings: ReviewerSettings): Reviewer {
  const usageLines: string[] = [];
  const tally = createReviewerTally(settings.budgetUsd);
  const run: ClaudeRunner = async (prompt) => {
    const slot = tally.reserve();
    const dir = await mkdtemp(join(settings.workRoot ?? tmpdir(), REVIEWER_DIR_PREFIX));
    try {
      const { code, stdout } = await spawnReviewer(prompt, dir, settings, slot);
      slot.answered(stdout);
      const usage = reviewerUsageLine(stdout);
      if (usage !== undefined) usageLines.push(usage);
      if (code !== 0) throw new Error(`claude exited with ${String(code)}`);
      console.error(`reviewer answered on: ${reviewerModels(stdout).join(', ') || 'unknown'}`);
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { run: settings.budgetUsd === undefined ? run : oneAtATime(run), takeUsageLines: () => usageLines.splice(0), report: tally.report };
}
