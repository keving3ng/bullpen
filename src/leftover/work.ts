import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sleepUnlessAborted } from '../async.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { branchFor } from './queue.js';
import { boxEnv, proveIsolation, signInStillLinked, writeHome, type Box } from './sandbox.js';
import { hasSecretShape } from './scan.js';
import type { Job, Outcome } from './tick.js';

const run = promisify(execFile);
const RUN_LIMIT_MS = 3_600_000;
const POLL_MS = 180_000;
const STEP_LIMIT_MS = 900_000;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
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

async function publish(tree: string, job: Job): Promise<Outcome> {
  if ((await git(tree, ['status', '--porcelain'])).trim() === '') return { kind: 'nothing' };
  await git(tree, ['add', '-A']);
  if (hasSecretShape(await git(tree, ['diff', '--cached', '--unified=0', '--', '.', ':(exclude)*.test.ts']))) {
    throw new Error('secret-shaped text in the change; nothing was pushed');
  }
  await git(tree, ['commit', '--quiet', '--no-verify', '-m', `${job.ticketId}: ChatGPT leftover job, unreviewed`]);
  const branch = branchFor(job.ticketId);
  await git(tree, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`]);
  return { kind: 'branch', branch };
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
    const why = await runCodex(box, tree, out, job.prompt, stop);
    if (!(await signInStillLinked(box))) throw new Error('Codex replaced the sign-in link; check `codex login status` before the next run');
    if (why !== undefined) return { kind: 'stopped', why };
    if (job.writes) return await publish(tree, job);
    return { kind: 'note', text: cutCredentialShapes(await readFile(out, 'utf8')) };
  } finally {
    await rm(tree, { recursive: true, force: true });
    await rm(box.tmp, { recursive: true, force: true });
  }
}
