import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { abortAfter } from '../async.js';
import type { CoordUser } from '../config.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { runLiveDeploy } from './live-deploy.js';
import type { CandidateTests, LooseningNotice } from './live-deploy.js';
import { untrustedLines } from './untrusted-lines.js';

const RELEASES_DIR_NAME = 'release';
const CANDIDATE_DIR_NAME = 'candidate';
const HOME_DIR_NAME = 'home';
const REPO_DIR_NAME = 'repo';
const BUNDLE_NAME = 'main.bundle';
const LIVE_DIR_NAME = 'live';
const LIVE_HOME_DIR_NAME = 'live-home';
const RECORD_FILE_NAME = 'self-deploy.json';
const MINUTE_MS = 60_000;
const PIPE_GRACE_MS = 2000;
const BINARY_BY_CONTENT_ONLY = '* !diff\n';
const CLONE_TIMEOUT_MS = 5 * MINUTE_MS;
const INSTALL_TIMEOUT_MS = 20 * MINUTE_MS;
const SELF_DEPLOY_TIMEOUT_MS = 45 * MINUTE_MS;
const MAX_OUTPUT_CHARS = 100_000;
const SPAWN_FAILED_CODE = 1;
const INHERITED_KEYS: readonly string[] = ['PATH', 'BULLPEN_RUNTIME_SETTINGS'];

export interface ReleasePaths {
  dir: string;
  candidate: string;
  home: string;
  repo: string;
  bundle: string;
  live: string;
  liveHome: string;
  recordFile: string;
}

export function releasePaths(dataDir: string, releaseId: string): ReleasePaths {
  const dir = join(dataDir, RELEASES_DIR_NAME, releaseId);
  const candidate = join(dir, CANDIDATE_DIR_NAME);
  return {
    dir,
    candidate,
    home: join(candidate, HOME_DIR_NAME),
    repo: join(candidate, REPO_DIR_NAME),
    bundle: join(candidate, BUNDLE_NAME),
    live: join(dir, LIVE_DIR_NAME),
    liveHome: join(dir, LIVE_HOME_DIR_NAME),
    recordFile: join(dir, RECORD_FILE_NAME),
  };
}

export function workspaceIds(dataDir: string): string[] {
  const releasesDir = join(dataDir, RELEASES_DIR_NAME);
  return existsSync(releasesDir) ? readdirSync(releasesDir) : [];
}

export interface ReleaseRunInput {
  dataDir: string;
  user: CoordUser | undefined;
  releaseId: string;
  bundlePath: string;
  kegToken: string;
  reviewerCredential: { key: string; value: string };
  selfDeployEnv: Record<string, string>;
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  pollIntervalMs?: number;
  fetch: typeof fetch;
  signal: AbortSignal;
}

export interface ReleaseRunOutcome {
  step: 'clone' | 'install' | 'self-deploy';
  code: number;
  output: string;
}

interface CoordCommand {
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

function keepTail(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text;
}

function runAsCoord(command: CoordCommand, user: CoordUser | undefined, signal: AbortSignal): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const [file, ...rest] = command.args;
    if (file === undefined) {
      resolve({ code: SPAWN_FAILED_CODE, output: 'empty command' });
      return;
    }
    const ids = user === undefined ? {} : { uid: user.uid, gid: user.gid };
    const child = spawn(file, rest, {
      cwd: command.cwd,
      env: command.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: command.timeoutMs,
      killSignal: 'SIGKILL',
      detached: true,
      signal,
      ...ids,
    });
    let output = '';
    const collect = (chunk: Buffer): void => {
      output = keepTail(output + chunk.toString('utf8'));
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) =>
      resolve({
        code: SPAWN_FAILED_CODE,
        output: keepTail(`${output}\n${error.message}`),
      }),
    );
    child.on('exit', () => {
      killGroup(child.pid);
      const grace = abortAfter(PIPE_GRACE_MS);
      grace.abort.signal.addEventListener('abort', () => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
      child.on('close', grace.cancel);
    });
    child.on('close', (code) => resolve({ code: code ?? SPAWN_FAILED_CODE, output }));
  });
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function inheritedEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of INHERITED_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function prepareDir(fs: FsOps, input: ReleaseRunInput, paths: ReleasePaths): void {
  const releasesDir = join(input.dataDir, RELEASES_DIR_NAME);
  fs.mkdir(releasesDir, RUNS_DIR_MODE);
  fs.chmod(releasesDir, RUNS_DIR_MODE);
  fs.mkdirNew(paths.dir, RUNS_DIR_MODE);
  fs.chmod(paths.dir, RUNS_DIR_MODE);
  fs.mkdirNew(paths.liveHome, COORD_DIR_MODE);
  fs.mkdirNew(paths.candidate, COORD_DIR_MODE);
  fs.chmod(paths.candidate, COORD_DIR_MODE);
  copyCoordFile(input.bundlePath, paths.bundle);
  fs.mkdirNew(paths.home, COORD_DIR_MODE);
  fs.chmod(paths.home, COORD_DIR_MODE);
  if (input.user === undefined) return;
  for (const path of [paths.bundle, paths.home, paths.candidate]) fs.chown(path, input.user.uid, input.user.gid);
}

async function testCandidate(paths: ReleasePaths, env: Record<string, string>, user: CoordUser | undefined, signal: AbortSignal): Promise<CandidateTests> {
  const tests = await runAsCoord({ args: ['npm', 'test'], cwd: paths.repo, env, timeoutMs: SELF_DEPLOY_TIMEOUT_MS }, user, signal);
  return { passed: tests.code === 0, output: tests.output };
}

export async function runReleaseSelfDeploy(fs: FsOps, input: ReleaseRunInput): Promise<ReleaseRunOutcome> {
  const paths = releasePaths(input.dataDir, input.releaseId);
  prepareDir(fs, input, paths);
  const base = inheritedEnv(paths.home);
  const clone = await runAsCoord(
    { args: ['git', 'clone', '--quiet', '--branch', 'main', paths.bundle, paths.repo], cwd: paths.candidate, env: base, timeoutMs: CLONE_TIMEOUT_MS },
    input.user,
    input.signal,
  );
  if (clone.code !== 0) return { step: 'clone', code: clone.code, output: untrustedLines('clone', clone.output) };
  const gitEnv = inheritedEnv(paths.liveHome);
  const liveClone = await runAsCoord(
    { args: ['git', 'clone', '--quiet', '--branch', 'main', input.bundlePath, paths.live], cwd: paths.dir, env: gitEnv, timeoutMs: CLONE_TIMEOUT_MS },
    undefined,
    input.signal,
  );
  if (liveClone.code !== 0) return { step: 'clone', ...liveClone };
  fs.mkdir(join(paths.live, '.git', 'info'), COORD_DIR_MODE);
  fs.writeNewFile(join(paths.live, '.git', 'info', 'attributes'), BINARY_BY_CONTENT_ONLY, COORD_DIR_MODE);
  const install = await runAsCoord(
    { args: ['npm', 'ci', '--no-audit', '--no-fund'], cwd: paths.repo, env: base, timeoutMs: INSTALL_TIMEOUT_MS },
    input.user,
    input.signal,
  );
  if (install.code !== 0) return { step: 'install', code: install.code, output: untrustedLines('install', install.output) };
  const deploy = await runLiveDeploy({
    liveDir: paths.live,
    gitEnv,
    selfDeployEnv: input.selfDeployEnv,
    recordFile: paths.recordFile,
    kegToken: input.kegToken,
    attempt: input.releaseId,
    reviewerCredential: input.reviewerCredential,
    runTests: (signal) => testCandidate(paths, base, input.user, signal),
    announceLoosening: input.announceLoosening,
    fetch: input.fetch,
    ...(input.pollIntervalMs === undefined ? {} : { pollIntervalMs: input.pollIntervalMs }),
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(SELF_DEPLOY_TIMEOUT_MS)]),
  });
  return { step: 'self-deploy', ...deploy };
}

export async function removeWorkspace(dataDir: string, releaseId: string, user: CoordUser | undefined): Promise<void> {
  const { dir } = releasePaths(dataDir, releaseId);
  await runAsCoord(
    {
      args: ['rm', '-rf', '--', dir],
      cwd: '/',
      env: { PATH: process.env['PATH'] ?? '' },
      timeoutMs: CLONE_TIMEOUT_MS,
    },
    user,
    new AbortController().signal,
  );
  rmSync(dir, { recursive: true, force: true });
}
