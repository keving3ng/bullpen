/**
 * BULLPEN-163: the release job's workspace, `${data}/release/<id>/`, and the one command it runs there: the same
 * `npm run self-deploy` a coordinator runs (tests, a fresh reviewer, Keg's gated endpoint), as the coord user.
 *
 * Bullpen (root) creates the dir and every secret file in it exclusively, then hands it to coord, exactly as a run dir
 * is prepared (supervisor prepareRunDir): the minted Keg token (0600), the reviewer's Claude credential (0600), a fresh
 * HOME and the bundle of main Bullpen fetched itself. Coord clones main from that bundle (so `origin` is the bundle and
 * `npm run self-deploy`'s HEAD == origin/main check holds without any GitHub credential), installs and runs.
 */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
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
/** The coordinator command limit's default (BULLPEN_COMMAND_MAX_MINUTES): tests, the reviewer and Keg's 15 minutes. */
const SELF_DEPLOY_TIMEOUT_MS = 45 * MINUTE_MS;
/** Only the end of the output is kept: the last line is the outcome. */
const MAX_OUTPUT_CHARS = 8_000;
const SPAWN_FAILED_CODE = 1;
/** The env keys a release run takes from Bullpen's own env, as a coordinator's does (coordinator/env.ts). */
const INHERITED_KEYS: readonly string[] = ['PATH', 'BULLPEN_SELF_DEPLOY_OBJECTED', 'BULLPEN_RUNTIME_SETTINGS'];

export interface ReleasePaths {
  dir: string;
  home: string;
  repo: string;
  bundle: string;
  tokenFile: string;
  /** BULLPEN-163: the release id, beside the token file, where `npm run self-deploy` reads its attempt id. */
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

/** What a release run needs: the secrets go only into 0600 files, never into argv or Bullpen's logs. */
export interface ReleaseRunInput {
  dataDir: string;
  user: CoordUser | undefined;
  releaseId: string;
  bundlePath: string;
  kegToken: string;
  /** The reviewer's one Claude credential line (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`). */
  reviewerCredential: { key: string; value: string };
  /** WORKBENCH_TASK_ID, KEG_URL, KEG_AGENT, BULLPEN_TICKET_TITLE, BULLPEN_TICKET_ACCEPTANCE, BULLPEN_SELF_DEPLOY_ALSO. */
  selfDeployEnv: Record<string, string>;
  signal: AbortSignal;
}

/** How the run ended: `npm run self-deploy`'s exit code (or the failed setup step's), and the end of its output. */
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

/** Runs one command as coord with exactly `env`; resolves with its exit code and the end of its output, never rejects. */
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

/** Root creates every entry exclusively (a planted path or symlink fails), then hands the tree to coord. */
function prepareDir(fs: FsOps, input: ReleaseRunInput, paths: ReleasePaths): void {
  // BULLPEN-165: mkdir's mode is masked by Bullpen's 077 umask (a 0700 dir coord cannot enter, so git saw no bundle);
  // set it exactly, as isolation.ts does for `${data}/run`, so an already-created dir is repaired too.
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

/**
 * Prepares the workspace and runs clone, `npm ci` and `npm run self-deploy` as coord. Throws only when the dir cannot be
 * prepared; a failed step is an outcome. The caller reads the self-deploy record and removes the dir (removeWorkspace).
 */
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

/** Removes the workspace: first as coord (it can only remove what coord could), then whatever is left as Bullpen. */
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
