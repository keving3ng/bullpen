import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { errorMessage } from '../errors.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { runLiveDeploy } from './live-deploy.js';
import { sweepTestUser } from './test-user-sweep.js';
import { failedTestFiles, findCulprit } from './culprit.js';
import type { Culprit } from './culprit.js';
import { EXIT_CHANGE_REFUSED } from '../selfdeploy/run.js';
import type { LooseningNotice, SwapAnswer } from './live-deploy.js';
import type { ReviewerReport } from '../selfdeploy/reviewer-billing.js';
import type { Attest } from '../selfdeploy/reviewer-attestation.js';
import { runAsCoord } from './run-as.js';
import { untrustedLines } from './untrusted-lines.js';
import type { TestRun } from './test-failure.js';
import { runTimed } from './timed-command.js';
import { UNTRACED } from '../trace/spans.js';
import type { StepTimer } from '../trace/spans.js';

const RELEASES_DIR_NAME = 'release';
const CANDIDATE_DIR_NAME = 'candidate';
const HOME_DIR_NAME = 'home';
const REPO_DIR_NAME = 'repo';
const BUNDLE_NAME = 'main.bundle';
const TMP_DIR_NAME = 'tmp';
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
  testUser?: CoordUser | undefined;
  sweep?: ((user: CoordUser) => Promise<void>) | undefined;
  awaitSwap?: ((gone: AbortSignal) => Promise<SwapAnswer>) | undefined;
  releaseId: string;
  bundlePath: string;
  kegToken: string;
  reviewerCredential: { key: string; value: string; budgetUsd?: number | undefined };
  selfDeployEnv: Record<string, string>;
  releaseCommit: string;
  attest?: Attest | undefined;
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  onReviewed?: ((report: ReviewerReport) => void) | undefined;
  onTestsFailed?: ((run: TestRun) => void) | undefined;
  culpritFrom?: string | undefined;
  culpritHead?: string | undefined;
  pollIntervalMs?: number;
  steps?: StepTimer | undefined;
  signal: AbortSignal;
}

export interface ReleaseRunOutcome {
  step: 'sweep' | 'clone' | 'install' | 'self-deploy';
  code: number;
  output: string;
  reviewer?: ReviewerReport | undefined;
  culprit?: Culprit | undefined;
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

function prepareDir(fs: FsOps, input: ReleaseRunInput, paths: ReleasePaths, user: CoordUser | undefined): void {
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
  const owned = [paths.bundle, paths.home, paths.candidate];
  if (input.testUser !== undefined) {
    const tmp = join(paths.candidate, TMP_DIR_NAME);
    fs.mkdirNew(tmp, COORD_DIR_MODE);
    fs.chmod(tmp, COORD_DIR_MODE);
    owned.push(tmp);
  }
  if (user === undefined) return;
  for (const path of owned) fs.chown(path, user.uid, user.gid);
}

async function sweepProblem({ testUser, sweep = sweepTestUser }: ReleaseRunInput): Promise<string | undefined> {
  if (testUser === undefined) return undefined;
  try {
    await sweep(testUser);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export async function runReleaseSelfDeploy(fs: FsOps, input: ReleaseRunInput): Promise<ReleaseRunOutcome> {
  const paths = releasePaths(input.dataDir, input.releaseId);
  const user = input.testUser ?? input.user;
  const steps = input.steps ?? UNTRACED;
  const unswept = await sweepProblem(input);
  if (unswept !== undefined) return { step: 'sweep', code: 1, output: unswept };
  prepareDir(fs, input, paths, user);
  const base = { ...inheritedEnv(paths.home), ...(input.testUser === undefined ? {} : { TMPDIR: join(paths.candidate, TMP_DIR_NAME) }) };
  const clone = await runTimed(
    steps,
    'copy',
    { args: ['git', 'clone', '--quiet', '--branch', 'main', paths.bundle, paths.repo], cwd: paths.candidate, env: base, timeoutMs: CLONE_TIMEOUT_MS },
    user,
    input.signal,
  );
  if (clone.code !== 0) return { step: 'clone', code: clone.code, output: untrustedLines('clone', clone.output) };
  const gitEnv = inheritedEnv(paths.liveHome);
  const liveClone = await runTimed(
    steps,
    'copy',
    { args: ['git', 'clone', '--quiet', '--branch', 'main', input.bundlePath, paths.live], cwd: paths.dir, env: gitEnv, timeoutMs: CLONE_TIMEOUT_MS },
    undefined,
    input.signal,
  );
  if (liveClone.code !== 0) return { step: 'clone', ...liveClone };
  fs.mkdir(join(paths.live, '.git', 'info'), COORD_DIR_MODE);
  fs.writeNewFile(join(paths.live, '.git', 'info', 'attributes'), BINARY_BY_CONTENT_ONLY, COORD_DIR_MODE);
  const install = await runTimed(
    steps,
    'install',
    { args: ['npm', 'ci', '--no-audit', '--no-fund'], cwd: paths.repo, env: base, timeoutMs: INSTALL_TIMEOUT_MS },
    user,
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
    user,
    sweepUser: input.testUser !== undefined,
    awaitSwap: input.awaitSwap,
    timeoutMs: SELF_DEPLOY_TIMEOUT_MS,
    releaseCommit: input.releaseCommit,
    attest: input.attest,
    announceLoosening: input.announceLoosening,
    onReviewed: input.onReviewed,
    onTestsFailed: input.onTestsFailed,
    steps,
    ...(input.pollIntervalMs === undefined ? {} : { pollIntervalMs: input.pollIntervalMs }),
    signal: input.signal,
  });
  const { culpritFrom, culpritHead } = input;
  if (culpritFrom === undefined || culpritHead === undefined || deploy.code !== EXIT_CHANGE_REFUSED || failedTestFiles(deploy.output).length === 0) return { step: 'self-deploy', ...deploy };
  const culprit = await steps.time('find_culprit', () => findCulprit({
    trustedDir: paths.live,
    trustedEnv: gitEnv,
    testDir: paths.repo,
    testEnv: base,
    testUser: user,
    base: culpritFrom,
    head: culpritHead,
    output: deploy.output,
    signal: input.signal,
    afterCommand: async () => {
      if (input.testUser !== undefined) await (input.sweep ?? sweepTestUser)(input.testUser);
    },
  })).catch((error: unknown): Culprit => ({ kind: 'unknown', why: errorMessage(error) }));
  return { step: 'self-deploy', ...deploy, culprit };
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
