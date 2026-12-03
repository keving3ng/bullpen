/**
 * `npm run self-deploy`, run by a bullpen coordinator after it pushed to main (see run.ts):
 * tests and a fresh reviewer pass in parallel, then Keg's gated self-deploy endpoint.
 * Every printed line goes through a redactor holding the Keg token.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '../store/redact.js';
import { EXIT_FAIL, runSelfDeploy } from './run.js';

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const REVIEWER_TIMEOUT_MS = 15 * 60 * 1000;
const REVIEWER_MODEL = 'opus';
/** No tools and no MCP servers: the reviewer reads the prompt and answers, nothing else. */
const REVIEWER_ARGS = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--model', REVIEWER_MODEL];
const REVIEWER_DIR_PREFIX = 'bullpen-reviewer-';
const CLAUDE_CONFIG_DIR_NAME = '.claude';
const TEST_COMMAND = 'npm';
const TEST_ARGS = ['test'];
/** Test output goes to stderr so stdout carries only this script's own lines. */
const STDERR_FD = 2;

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { maxBuffer: GIT_MAX_BUFFER_BYTES }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`git ${args[0] ?? ''} failed: ${stderr.trim()}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function runTests(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(TEST_COMMAND, TEST_ARGS, { stdio: ['ignore', STDERR_FD, STDERR_FD] });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function spawnReviewer(prompt: string, dir: string): Promise<string> {
  // Auth stays CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY from the env; settings, hooks and CLAUDE.md come from nowhere.
  const env = { ...process.env, CLAUDE_CONFIG_DIR: join(dir, CLAUDE_CONFIG_DIR_NAME) };
  return new Promise((resolve, reject) => {
    const child = spawn('claude', REVIEWER_ARGS, { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: REVIEWER_TIMEOUT_MS });
    const stdout: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.on('error', (error) => reject(error));
    // A claude that dies before reading its prompt surfaces through 'close'; the broken pipe is not a second failure.
    child.stdin.on('error', () => undefined);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`claude exited with ${String(code)}`));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.end(prompt);
  });
}

/**
 * The reviewer runs in a fresh empty directory with a fresh config dir, so the change under review
 * cannot steer it through the worktree's CLAUDE.md, .claude settings, hooks or .mcp.json.
 */
async function runClaude(prompt: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), REVIEWER_DIR_PREFIX));
  try {
    return await spawnReviewer(prompt, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

runSelfDeploy({
  git,
  runTests,
  claude: runClaude,
  fetch,
  env: process.env,
  readTextFile: (path) => readFile(path, 'utf8'),
  writeTextFile: (path, content) => writeFile(path, content, 'utf8'),
  registerSecret: (value) => redactor.register(value),
  print,
}).then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`self-deploy: error: ${redactor.redact(message)}\n`);
    process.exit(EXIT_FAIL);
  },
);
