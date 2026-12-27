import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { sleepUnlessAborted } from '../async.js';
import { branchFor } from './queue.js';
import { boxEnv, proveIsolation, signInStillLinked, writeHome, type Box } from './sandbox.js';
import { hasSecretShape } from './scan.js';
import type { Job, Outcome } from './tick.js';

const run = promisify(execFile);
const RUN_LIMIT_MS = 3_600_000;
const POLL_MS = 180_000;
const STEP_LIMIT_MS = 900_000;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const AUTHOR = ['-c', 'user.name=ChatGPT leftover job', '-c', 'user.email=leftover-job@localhost'];
const CI_PATHS = /^\.github\//i;
const SCANNED_AS_FIXTURES = /(\.test\.ts|^test\/|\.md)$/;
const QUIET_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

export interface WorkDeps {
  root: string;
  box: Omit<Box, 'home' | 'tmp'>;
  remoteFor(projectId: string): Promise<string>;
}

async function git(tree: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', tree, ...QUIET_GIT, ...args], { timeout: STEP_LIMIT_MS, maxBuffer: OUTPUT_LIMIT });
  return stdout;
}

async function secretFile(tree: string): Promise<string | undefined> {
  const tracked = (await git(tree, ['ls-files', '-z'])).split('\0').filter((path) => path !== '' && !SCANNED_AS_FIXTURES.test(path));
  for (const path of tracked) {
    const full = join(tree, path);
    if ((await stat(full)).isFile() && hasSecretShape(await readFile(full, 'utf8'))) return path;
  }
  return undefined;
}

async function prepare(deps: WorkDeps, job: Job, tree: string): Promise<void> {
  const remote = await deps.remoteFor(job.projectId);
  await run('git', ['clone', '--quiet', '--depth', '1', remote, tree], { timeout: STEP_LIMIT_MS });
  const found = await secretFile(tree);
  if (found !== undefined) throw new Error(`secret-shaped text in tracked file ${found}; nothing was sent`);
  await git(tree, ['checkout', '--quiet', '-b', branchFor(job.ticketId)]);
  await run('npm', ['ci', '--silent'], { cwd: tree, timeout: STEP_LIMIT_MS, maxBuffer: OUTPUT_LIMIT });
}

async function runCodex(box: Box, tree: string, out: string, prompt: string, stop: () => Promise<string | undefined>): Promise<string | undefined> {
  const args = ['exec', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '-C', tree, '-o', out, '-'];
  const child = spawn(box.codex, args, { env: boxEnv(box), cwd: tree, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  const over = new AbortController();
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  }).finally(() => over.abort());
  child.stdin.end(prompt);
  const deadline = Date.now() + RUN_LIMIT_MS;
  const watch = async (): Promise<string | undefined> => {
    while (!over.signal.aborted) {
      await sleepUnlessAborted(POLL_MS, over.signal);
      if (over.signal.aborted) return undefined;
      const why = Date.now() > deadline ? 'the job ran for an hour' : await stop();
      if (why !== undefined) return why;
    }
    return undefined;
  };
  const kill = (): void => {
    if (child.pid !== undefined && child.exitCode === null) process.kill(-child.pid, 'SIGKILL');
  };
  try {
    const why = await Promise.race([watch(), exit.then(() => undefined)]);
    if (why !== undefined) return why;
    const code = await exit;
    return code === 0 ? undefined : `codex exited with ${code}`;
  } finally {
    kill();
    over.abort();
  }
}

async function refuseNestedRepositories(tree: string): Promise<void> {
  const entries = await readdir(tree, { recursive: true });
  const nested = entries.find((path) => path !== '.git' && !path.startsWith('.git/') && basename(path).toLowerCase() === '.git');
  if (nested !== undefined) throw new Error(`the change holds a nested repository at ${nested}; nothing was pushed`);
}

async function trustedGit(tree: string, gitDir: string, args: string[]): Promise<string> {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const all = [`--git-dir=${gitDir}`, `--work-tree=${tree}`, ...QUIET_GIT, ...AUTHOR, ...args];
  const { stdout } = await run('git', all, { cwd: tree, env, timeout: STEP_LIMIT_MS, maxBuffer: OUTPUT_LIMIT });
  return stdout;
}

function addedLines(diff: string): string {
  return diff.split('\n').filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n');
}

export async function publish(tree: string, gitDir: string, job: Job): Promise<Outcome> {
  await refuseNestedRepositories(tree);
  await trustedGit(tree, gitDir, ['add', '-A']);
  const staged = (await trustedGit(tree, gitDir, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean);
  if (staged.length === 0) return { kind: 'nothing' };
  const pipeline = staged.find((path) => CI_PATHS.test(path));
  if (pipeline !== undefined) throw new Error(`the change edits CI (${pipeline}); nothing was pushed`);
  const diff = await trustedGit(tree, gitDir, ['diff', '--cached', '--unified=0', '--text', '--no-ext-diff', '--no-textconv']);
  if (hasSecretShape(addedLines(diff))) throw new Error('secret-shaped text in the change; nothing was pushed');
  await trustedGit(tree, gitDir, ['commit', '--quiet', '--no-verify', '-m', `${job.ticketId}: ChatGPT leftover job, unreviewed`]);
  const branch = branchFor(job.ticketId);
  const remote = (await trustedGit(tree, gitDir, ['remote', 'get-url', 'origin'])).trim();
  await run('git', [`--git-dir=${gitDir}`, ...QUIET_GIT, 'push', '--quiet', remote, `HEAD:refs/heads/${branch}`], { timeout: STEP_LIMIT_MS });
  return { kind: 'branch', branch };
}

function noteFrom(text: string): Outcome {
  if (hasSecretShape(text)) throw new Error('secret-shaped text in the answer; it was withheld');
  return { kind: 'note', text };
}

export async function work(deps: WorkDeps, job: Job, stop: () => Promise<string | undefined>): Promise<Outcome> {
  const folder = join(deps.root, 'jobs', job.ticketId.toLowerCase());
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const tree = join(folder, 'tree');
  const box: Box = { ...deps.box, home: join(folder, 'home'), tmp: join(folder, 'tmp') };
  const out = join(folder, 'final.md');
  try {
    await prepare(deps, job, tree);
    await writeHome(box);
    await proveIsolation(box, tree);
    const gitDir = join(folder, 'trusted.git');
    await cp(join(tree, '.git'), gitDir, { recursive: true });
    const why = await runCodex(box, tree, out, job.prompt, stop);
    if (!(await signInStillLinked(box))) throw new Error('Codex replaced the sign-in link; check `codex login status` before the next run');
    if (why !== undefined) return { kind: 'stopped', why };
    if (job.writes) return await publish(tree, gitDir, job);
    return noteFrom(await readFile(out, 'utf8'));
  } finally {
    await rm(tree, { recursive: true, force: true });
    await rm(box.tmp, { recursive: true, force: true });
  }
}
