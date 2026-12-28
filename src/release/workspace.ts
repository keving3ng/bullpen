import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { runLiveDeploy } from './live-deploy.js';
import type { LooseningNotice } from './live-deploy.js';
import type { ReviewerReport } from '../selfdeploy/reviewer-billing.js';
import { runAsCoord } from './run-as.js';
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
const BINARY_BY_CONTENT_ONLY = '* !diff\n';
const CLONE_TIMEOUT_MS = 5 * MINUTE_MS;
const INSTALL_TIMEOUT_MS = 20 * MINUTE_MS;
const SELF_DEPLOY_TIMEOUT_MS = 45 * MINUTE_MS;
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
  reviewerCredential: { key: string; value: string; budgetUsd?: number | undefined };
  selfDeployEnv: Record<string, string>;
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  onReviewed?: ((report: ReviewerReport) => void) | undefined;
  pollIntervalMs?: number;
  signal: AbortSignal;
}

export interface ReleaseRunOutcome {
  step: 'clone' | 'install' | 'self-deploy';
  code: number;
  output: string;
  reviewer?: ReviewerReport | undefined;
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
    tests: { args: ['npm', 'test'], cwd: paths.repo, env: base, timeoutMs: SELF_DEPLOY_TIMEOUT_MS },
    user: input.user,
    announceLoosening: input.announceLoosening,
    onReviewed: input.onReviewed,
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
