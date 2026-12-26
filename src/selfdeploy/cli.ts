import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Redactor } from '../store/redact.js';
import { buildReviewerEnv, registerReviewerCredentials } from './reviewer-env.js';
import { EXIT_FAIL, runSelfDeploy } from './run.js';
import { reviewerArgs, reviewerModels } from './reviewer.js';
import { reviewerUsageLine } from './reviewer-usage.js';
import { fastModeOffArgs } from '../runtime-settings.js';
import { errorMessage } from '../errors.js';

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const REVIEWER_TIMEOUT_MS = 15 * 60 * 1000;
const REVIEWER_DIR_PREFIX = 'bullpen-reviewer-';
const TEST_COMMAND = 'npm';
const TEST_ARGS = ['test'];
const STDERR_FD = 2;

type ReviewerChild = ChildProcessByStdio<Writable, Readable, null>;

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const onDone = (error: Error | null, stdout: string, stderr: string): void => {
      if (error === null) resolve(stdout.trim());
      else reject(new Error(`git ${args[0] ?? ''} failed: ${stderr.trim()}`));
    };
    execFile('git', args, { maxBuffer: GIT_MAX_BUFFER_BYTES }, onDone);
  });
}

function runTests(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(TEST_COMMAND, TEST_ARGS, { stdio: ['ignore', STDERR_FD, STDERR_FD] });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function collectStdout(child: ReviewerChild): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error(`claude exited with ${String(code)}`));
    });
  });
}

function spawnReviewer(prompt: string, dir: string): Promise<string> {
  const env = buildReviewerEnv(process.env, dir);
  registerReviewerCredentials(env, (value) => redactor.register(value));
  const child = spawn('claude', reviewerArgs(fastModeOffArgs(process.env)), { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: REVIEWER_TIMEOUT_MS });
  const stdout = collectStdout(child);
  child.stdin.on('error', () => undefined);
  child.stdin.end(prompt);
  return stdout;
}

const usageLines: string[] = [];

async function runClaude(prompt: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), REVIEWER_DIR_PREFIX));
  try {
    const stdout = await spawnReviewer(prompt, dir);
    console.error(`reviewer answered on: ${reviewerModels(stdout).join(', ') || 'unknown'}`);
    const usage = reviewerUsageLine(stdout);
    if (usage !== undefined) usageLines.push(usage);
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function reportUsage(): void {
  for (const line of usageLines.splice(0)) console.error(line);
}

async function deploy(): Promise<number> {
  return runSelfDeploy({
    git,
    runTests,
    claude: runClaude,
    fetch,
    env: process.env,
    readTextFile: (path) => readFile(path, 'utf8'),
    writeTextFile: (path, content) => writeFile(path, content, 'utf8'),
    registerSecret: (value) => redactor.register(value),
    print,
    reportUsage,
  });
}

async function main(): Promise<number> {
  try {
    return await deploy();
  } finally {
    reportUsage();
  }
}

function exitWith(code: number): never {
  process.exit(code);
}

function exitOnError(error: unknown): never {
  process.stderr.write(`self-deploy: error: ${redactor.redact(errorMessage(error))}\n`);
  process.exit(EXIT_FAIL);
}

main().then(exitWith, exitOnError);
