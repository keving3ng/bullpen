import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sleepUnlessAborted } from '../async.js';
import type { CoordUser } from '../config.js';
import { buildHardenedGitAuthEnv, hardenedGitConfigEnv } from '../coordinator/env.js';
import { roleModel } from '../model-roles.js';
import { advisedRun, HOUR_PASSED, type Turn } from './advisor.js';
import { branchFor } from './queue.js';
import { hasSecretShape, signInValues } from './scan.js';
import type { Job, Outcome } from './tick.js';
import { asCodex, codexEnv, resetCodexHome, runAs, stopCodexProcesses, type Box } from './users.js';

const RUN_LIMIT_MS = 3_600_000;
const POLL_MS = 60_000;
const PLAN_READ_MS = 10_000;
const PASSABLE_MODE = 0o711;
const PRIVATE_MODE = 0o700;
const AUTHOR = ['-c', 'user.name=ChatGPT leftover job', '-c', 'user.email=leftover-job@localhost'];
const CI_PATHS = /^\.github\//i;
const SCANNED_AS_FIXTURES = /(\.test\.ts|^test\/|\.md)$/;
const EXEC_ARGS = ['exec', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'danger-full-access'];

export interface WorkDeps {
  box: Box;
  remoteFor(projectId: string): Promise<{ url: string; token: string }>;
  shutdown?: AbortSignal;
  started?(pid: number, job: Job): () => void;
}

export interface Repo {
  tree: string;
  gitDir: string;
  user: CoordUser;
  env: Record<string, string>;
  remoteEnv: Record<string, string>;
}

function repoFor(box: Box, token: string): Repo {
  const home = join(box.folder, 'git');
  const base = { PATH: process.env['PATH'] ?? '', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const env = { ...base, ...hardenedGitConfigEnv('', '*') };
  const remoteEnv = { ...base, ...buildHardenedGitAuthEnv(token, '*') };
  return { tree: join(box.folder, 'job', 'tree'), gitDir: join(home, 'trusted.git'), user: box.gitUser, env, remoteEnv };
}

async function git(repo: Repo, args: string[], env: Record<string, string> = repo.env): Promise<string> {
  return runAs(repo.user, ['git', ...args], dirname(repo.gitDir), env);
}

async function trustedGit(repo: Repo, args: string[]): Promise<string> {
  return git(repo, [...trustedArgs(repo), ...args]);
}

function trustedArgs(repo: Repo): string[] {
  return [`--git-dir=${repo.gitDir}`, `--work-tree=${repo.tree}`, ...AUTHOR];
}

async function own(user: CoordUser, path: string): Promise<void> {
  await runAs({ uid: 0, gid: 0 }, ['chown', '-R', '-h', `${user.uid}:${user.gid}`, path], '/', { PATH: process.env['PATH'] ?? '' });
}

async function privateDir(user: CoordUser, path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await chmod(path, PRIVATE_MODE);
  await own(user, path);
}

async function freshFolders(box: Box): Promise<void> {
  await rm(box.folder, { recursive: true, force: true });
  await mkdir(box.folder, { recursive: true });
  await chmod(box.folder, PASSABLE_MODE);
  await privateDir(box.gitUser, join(box.folder, 'git'));
  await privateDir(box.gitUser, join(box.folder, 'job'));
}

async function secretFile(repo: Repo): Promise<string | undefined> {
  const tracked = (await trustedGit(repo, ['ls-files', '-z'])).split('\0').filter((path) => path !== '' && !SCANNED_AS_FIXTURES.test(path));
  for (const path of tracked) {
    const full = join(repo.tree, path);
    if ((await lstat(full)).isFile() && hasSecretShape(await readFile(full, 'utf8'))) return path;
  }
  return undefined;
}

async function prepare(box: Box, repo: Repo, url: string, job: Job): Promise<void> {
  await git(repo, ['clone', '--quiet', '--depth', '1', url, repo.tree], repo.remoteEnv);
  await runAs(repo.user, ['cp', '-a', join(repo.tree, '.git'), repo.gitDir], '/', repo.env);
  const found = await secretFile(repo);
  if (found !== undefined) throw new Error(`secret-shaped text in tracked file ${found}; nothing was sent`);
  await trustedGit(repo, ['checkout', '--quiet', '-b', branchFor(job.ticketId)]);
  const scratch = join(box.folder, 'job', 'tmp');
  await mkdir(scratch, { recursive: true });
  await own(box.codexUser, join(box.folder, 'job'));
}

function ignoreBrokenPipe(error: Error): string {
  return error.message;
}

interface Watch {
  stop(): Promise<string | undefined>;
  deadline: number;
}

function codexArgs(box: Box, tree: string, turn: Turn): string[] {
  const { model, effort } = roleModel(turn.role);
  return [...EXEC_ARGS, '-m', model, '-c', `model_reasoning_effort="${effort}"`, '-C', tree, '-o', join(box.folder, 'job', turn.output), '-'];
}

async function runCodex(deps: WorkDeps, tree: string, job: Job, turn: Turn, { stop, deadline }: Watch): Promise<string | undefined> {
  const { box, shutdown } = deps;
  const args = codexArgs(box, tree, turn);
  const child = spawn(box.codex, args, { ...asCodex(box), cwd: tree, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  const finished = child.pid === undefined ? undefined : deps.started?.(child.pid, job);
  const over = new AbortController();
  const wake = shutdown === undefined ? over.signal : AbortSignal.any([over.signal, shutdown]);
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  }).finally(() => over.abort());
  child.stdin?.once('error', ignoreBrokenPipe);
  child.stdin?.end(turn.prompt);
  const watch = async (): Promise<string | undefined> => {
    while (!over.signal.aborted) {
      await sleepUnlessAborted(POLL_MS, wake);
      if (over.signal.aborted) return undefined;
      const why = Date.now() > deadline ? HOUR_PASSED : await stop();
      if (why !== undefined) return why;
    }
    return undefined;
  };
  try {
    const why = await Promise.race([watch(), exit.then(() => undefined)]);
    if (why !== undefined) return why;
    const code = await exit;
    return code === 0 ? undefined : `codex exited with ${code}`;
  } finally {
    over.abort();
    finished?.();
    await stopCodexProcesses(box);
  }
}

async function excludeNestedRepositories(repo: Repo): Promise<void> {
  const found = await runAs(repo.user, ['find', repo.tree, '-mindepth', '2', '-iname', '.git'], '/', repo.env);
  const nested = found.split('\n').find((path) => path !== '' && basename(path).toLowerCase() === '.git');
  if (nested !== undefined) await trustedGit(repo, ['config', '--add', 'core.excludesFile', await excludeList(repo, found)]);
}

async function excludeList(repo: Repo, found: string): Promise<string> {
  const list = join(dirname(repo.gitDir), 'exclude');
  const folders = found.split('\n').filter(Boolean).map((path) => `/${dirname(path).slice(repo.tree.length + 1)}/`);
  await runAs(repo.user, ['/bin/sh', '-c', 'printf "%s\\n" "$@" > "$0"', list, ...folders], '/', repo.env);
  return list;
}

function addedLines(diff: string): string {
  return diff.split('\n').filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n');
}

export async function publish(repo: Repo, job: Job, known: readonly string[] = []): Promise<Outcome> {
  await excludeNestedRepositories(repo);
  await trustedGit(repo, ['add', '-A']);
  const staged = (await trustedGit(repo, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean);
  if (staged.length === 0) return { kind: 'nothing' };
  const diff = await trustedGit(repo, ['diff', '--cached', '--unified=0', '--text', '--no-ext-diff', '--no-textconv']);
  if (hasSecretShape([...staged, addedLines(diff)].join('\n'), known)) throw new Error('secret-shaped text in the change; nothing was pushed');
  const pipeline = staged.find((path) => CI_PATHS.test(path));
  if (pipeline !== undefined) throw new Error(`the change edits CI (${pipeline}); nothing was pushed`);
  await trustedGit(repo, ['commit', '--quiet', '--no-verify', '-m', `${job.ticketId}: ChatGPT leftover job, unreviewed`]);
  const branch = branchFor(job.ticketId);
  await git(repo, [...trustedArgs(repo), 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], repo.remoteEnv);
  return { kind: 'branch', branch };
}

async function signInSecrets(box: Box): Promise<string[]> {
  return signInValues(await runAs(box.codexUser, ['cat', join(box.home, 'auth.json')], '/', codexEnv(box)));
}

async function noteFrom(box: Box, repo: Repo, known: readonly string[]): Promise<Outcome> {
  const text = await runAs(repo.user, ['cat', join(box.folder, 'job', 'final.md')], '/', repo.env);
  if (hasSecretShape(text, known)) throw new Error('secret-shaped text in the answer; it was withheld');
  return { kind: 'note', text };
}

async function takePlan(box: Box, seen: string[]): Promise<string> {
  const read = '[ -f "$0" ] && [ ! -L "$0" ] && head -c 16000 -- "$0"';
  const plan = await runAs(box.codexUser, ['/bin/sh', '-c', read, join(box.folder, 'job', 'plan.md')], '/', codexEnv(box), PLAN_READ_MS);
  seen.push(...await signInSecrets(box));
  return plan;
}

async function freshJob(box: Box, repo: Repo, url: string, job: Job): Promise<void> {
  await freshFolders(box);
  await prepare(box, repo, url, job);
  await resetCodexHome(box);
}

export async function work(deps: WorkDeps, job: Job, stop: () => Promise<string | undefined>): Promise<Outcome> {
  const { box } = deps;
  const { url, token } = await deps.remoteFor(job.projectId);
  const repo = repoFor(box, token);
  await stopCodexProcesses(box);
  try {
    await freshJob(box, repo, url, job);
    const before = await signInSecrets(box);
    const watch = { stop, deadline: Date.now() + RUN_LIMIT_MS };
    const planned = async (): Promise<string> => {
      const plan = await takePlan(box, before);
      await freshJob(box, repo, url, job);
      return plan;
    };
    const why = await advisedRun(job, {
      run: (turn) => runCodex(deps, repo.tree, job, turn, watch),
      takePlan: planned,
      overdue: () => Date.now() > watch.deadline,
      stop,
    });
    if (why !== undefined) return { kind: 'stopped', why };
    const known = [...before, ...(await signInSecrets(box))];
    await own(box.gitUser, join(box.folder, 'job'));
    return job.writes ? await publish(repo, job, known) : await noteFrom(box, repo, known);
  } finally {
    await stopCodexProcesses(box);
    await rm(box.folder, { recursive: true, force: true });
  }
}
