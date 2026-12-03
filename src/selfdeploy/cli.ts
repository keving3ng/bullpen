/**
 * `npm run self-deploy`, run by a bullpen coordinator after it pushed to main (see run.ts):
 * tests and a fresh reviewer pass in parallel, then Keg's gated self-deploy endpoint.
 * Every printed line goes through a redactor holding the Keg token.
 */
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Redactor } from '../store/redact.js';
import { buildReviewerEnv, registerReviewerCredentials } from './reviewer-env.js';
import { EXIT_FAIL, runSelfDeploy } from './run.js';

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const REVIEWER_TIMEOUT_MS = 15 * 60 * 1000;
const REVIEWER_MODEL = 'opus';
/** No tools and no MCP servers: the reviewer reads the prompt and answers, nothing else. */
const REVIEWER_ARGS = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--model', REVIEWER_MODEL];
const REVIEWER_DIR_PREFIX = 'bullpen-reviewer-';
const TEST_COMMAND = 'npm';
const TEST_ARGS = ['test'];
/** Test output goes to stderr so stdout carries only this script's own lines. */
const STDERR_FD = 2;

type ReviewerChild = ChildProcessByStdio<Writable, Readable, null>;

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** Resolves to the child's stdout when it exits 0; rejects on a spawn error or any other exit. */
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
  // Registered before the child starts, so nothing it or this script prints can carry the credential.
  registerReviewerCredentials(env, (value) => redactor.register(value));
  const child = spawn('claude', REVIEWER_ARGS, { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: REVIEWER_TIMEOUT_MS });
  const stdout = collectStdout(child);
  // A claude that dies before reading its prompt surfaces through 'close'; the broken pipe is not a second failure.
  child.stdin.on('error', () => undefined);
  child.stdin.end(prompt);
  return stdout;
}

/**
 * The reviewer runs in a fresh empty directory with a fresh HOME and config dir and an allowlisted env,
 * so the change under review cannot steer it (CLAUDE.md, .claude settings, hooks, .mcp.json) and it holds no other credential.
 */
async function runClaude(prompt: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), REVIEWER_DIR_PREFIX));
  try {
    return await spawnReviewer(prompt, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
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
  });
}

function exitWith(code: number): never {
  process.exit(code);
}

function exitOnError(error: unknown): never {
  process.stderr.write(`self-deploy: error: ${redactor.redact(messageOf(error))}\n`);
  process.exit(EXIT_FAIL);
}

main().then(exitWith, exitOnError);
