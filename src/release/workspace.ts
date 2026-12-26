import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, KEG_TOKEN_FILE_MODE, REVIEWER_AUTH_FILE_MODE, RUN_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { REVIEWER_AUTH_FILE_ENV, reviewerAuthFileContent } from '../selfdeploy/reviewer-env.js';
import { ATTEMPT_FILE_NAME } from '../selfdeploy/run.js';

const RELEASES_DIR_NAME = 'release';
const HOME_DIR_NAME = 'home';
const REPO_DIR_NAME = 'repo';
const BUNDLE_NAME = 'main.bundle';
const TOKEN_FILE_NAME = 'keg-token';
const REVIEWER_AUTH_FILE_NAME = 'reviewer-auth';
const RECORD_FILE_NAME = 'self-deploy.json';
const MINUTE_MS = 60_000;
const CLONE_TIMEOUT_MS = 5 * MINUTE_MS;
const INSTALL_TIMEOUT_MS = 20 * MINUTE_MS;
const SELF_DEPLOY_TIMEOUT_MS = 45 * MINUTE_MS;
const MAX_OUTPUT_CHARS = 100_000;
const SPAWN_FAILED_CODE = 1;
const INHERITED_KEYS: readonly string[] = ['PATH', 'BULLPEN_RUNTIME_SETTINGS'];

export interface ReleasePaths {
  dir: string;
  home: string;
  repo: string;
  bundle: string;
  tokenFile: string;
  attemptFile: string;
  reviewerAuthFile: string;
  recordFile: string;
}

export function releasePaths(dataDir: string, releaseId: string): ReleasePaths {
  const dir = join(dataDir, RELEASES_DIR_NAME, releaseId);
  return {
    dir,
    home: join(dir, HOME_DIR_NAME),
    repo: join(dir, REPO_DIR_NAME),
    bundle: join(dir, BUNDLE_NAME),
    tokenFile: join(dir, TOKEN_FILE_NAME),
    attemptFile: join(dir, ATTEMPT_FILE_NAME),
    reviewerAuthFile: join(dir, REVIEWER_AUTH_FILE_NAME),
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
    child.on('close', (code) => resolve({ code: code ?? SPAWN_FAILED_CODE, output }));
  });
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
  fs.mkdirNew(paths.dir, RUN_DIR_MODE);
  fs.chmod(paths.dir, RUN_DIR_MODE);
  fs.writeNewFile(paths.tokenFile, input.kegToken, KEG_TOKEN_FILE_MODE);
  fs.chmod(paths.tokenFile, KEG_TOKEN_FILE_MODE);
  fs.writeNewFile(paths.attemptFile, input.releaseId, KEG_TOKEN_FILE_MODE);
  fs.chmod(paths.attemptFile, KEG_TOKEN_FILE_MODE);
  fs.writeNewFile(paths.reviewerAuthFile, reviewerAuthFileContent(input.reviewerCredential), REVIEWER_AUTH_FILE_MODE);
  fs.chmod(paths.reviewerAuthFile, REVIEWER_AUTH_FILE_MODE);
  copyCoordFile(input.bundlePath, paths.bundle);
  fs.mkdirNew(paths.home, COORD_DIR_MODE);
  fs.chmod(paths.home, COORD_DIR_MODE);
  if (input.user === undefined) return;
  for (const path of [paths.tokenFile, paths.attemptFile, paths.reviewerAuthFile, paths.bundle, paths.home, paths.dir]) fs.chown(path, input.user.uid, input.user.gid);
}

export async function runReleaseSelfDeploy(fs: FsOps, input: ReleaseRunInput): Promise<ReleaseRunOutcome> {
  const paths = releasePaths(input.dataDir, input.releaseId);
  prepareDir(fs, input, paths);
  const base = inheritedEnv(paths.home);
  const clone = await runAsCoord(
    {
      args: ['git', 'clone', '--quiet', '--branch', 'main', paths.bundle, paths.repo],
      cwd: paths.dir,
      env: base,
      timeoutMs: CLONE_TIMEOUT_MS,
    },
    input.user,
    input.signal,
  );
  if (clone.code !== 0) return { step: 'clone', ...clone };
  const install = await runAsCoord(
    {
      args: ['npm', 'ci', '--no-audit', '--no-fund'],
      cwd: paths.repo,
      env: base,
      timeoutMs: INSTALL_TIMEOUT_MS,
    },
    input.user,
    input.signal,
  );
  if (install.code !== 0) return { step: 'install', ...install };
  const env = {
    ...base,
    ...input.selfDeployEnv,
    KEG_TOKEN_FILE: paths.tokenFile,
    BULLPEN_SELF_DEPLOY_FILE: paths.recordFile,
    [REVIEWER_AUTH_FILE_ENV]: paths.reviewerAuthFile,
  };
  const deploy = await runAsCoord(
    {
      args: ['npm', 'run', 'self-deploy'],
      cwd: paths.repo,
      env,
      timeoutMs: SELF_DEPLOY_TIMEOUT_MS,
    },
    input.user,
    input.signal,
  );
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
