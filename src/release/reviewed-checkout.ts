import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { sleepUnlessAborted } from '../async.js';
import type { CoordUser } from '../config.js';
import { KILL_ALL_COORD_PROCESSES } from '../coordinator/coord-exec.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { processesOf } from '../leftover/users.js';
import { gitRunner } from '../selfdeploy/process.js';
import type { GitRunner } from '../selfdeploy/run.js';
import { isRecord } from '../errors.js';
import { copyBuildOutputs } from './reviewed-outputs.js';
import { runAsCoord } from './run-as.js';
import type { CoordCommand } from './run-as.js';

const ROOT_DIR_NAME = 'reviewed-release';
const BINARY_BY_CONTENT_ONLY = '* !diff\n';
const MINUTE_MS = 60_000;
const CLONE_TIMEOUT_MS = 5 * MINUTE_MS;
const INSTALL_TIMEOUT_MS = 20 * MINUTE_MS;
const PREPARE_TIMEOUT_MS = 30 * MINUTE_MS;
const UPLOAD_TIMEOUT_MS = 20 * MINUTE_MS;
const MAX_ERROR_CHARS = 1000;
const EXIT_CHECKS = 50;
const EXIT_CHECK_MS = 100;
const NO_PROCESS_LEFT = 'No such process';

export type ReleaseExec = typeof runAsCoord;

export interface CheckoutOptions {
  dataDir: string;
  user: CoordUser | undefined;
  uploadUser: CoordUser | undefined;
  fs: FsOps;
  exec?: ReleaseExec;
  processesOf?: (uid: number) => Promise<number[]>;
}

export interface UploadInput {
  service: string;
  token: string;
  kegUrl: string;
  agent: string;
  sourceTask: string;
  releaseId: string;
  redact: (text: string) => string;
}

export interface Checkout {
  dir: string;
  git: GitRunner;
  prepare(): Promise<void>;
  upload(input: UploadInput): Promise<string>;
  remove(): void;
}

interface Paths {
  dir: string;
  review: string;
  reviewHome: string;
  tool: string;
  work: string;
  bundle: string;
  repo: string;
  prepareHome: string;
  upload: string;
  uploadHome: string;
}

function pathsOf(dataDir: string, releaseId: string): Paths {
  const dir = join(dataDir, ROOT_DIR_NAME, releaseId);
  const work = join(dir, 'work');
  return {
    dir,
    review: join(dir, 'review'),
    reviewHome: join(dir, 'review-home'),
    tool: join(dir, 'tool'),
    work,
    bundle: join(work, 'main.bundle'),
    repo: join(work, 'repo'),
    prepareHome: join(work, 'home'),
    upload: join(dir, 'upload'),
    uploadHome: join(dir, 'upload-home'),
  };
}

function envFor(home: string): Record<string, string> {
  return { HOME: home, PATH: process.env['PATH'] ?? '', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
}

function textList(descriptor: unknown, key: 'prepare' | 'include'): string[] {
  const list: unknown = isRecord(descriptor) ? (descriptor[key] ?? []) : undefined;
  if (!Array.isArray(list) || !list.every((part) => typeof part === 'string')) throw new Error(`keg.json has no readable ${key} list`);
  return list;
}

export function removeCheckouts(dataDir: string): void {
  rmSync(join(dataDir, ROOT_DIR_NAME), { recursive: true, force: true });
}

export interface CheckoutSource {
  main: SeedBundle;
  tool: SeedBundle;
  commit?: string;
}

async function waitForExit(uid: number, pidsOf: (uid: number) => Promise<number[]>, checksLeft = EXIT_CHECKS): Promise<void> {
  if ((await pidsOf(uid)).length === 0) return;
  if (checksLeft === 0) throw new Error('processes of the release user are still running');
  await sleepUnlessAborted(EXIT_CHECK_MS, new AbortController().signal, true);
  await waitForExit(uid, pidsOf, checksLeft - 1);
}

export async function openCheckout(options: CheckoutOptions, releaseId: string, bundles: CheckoutSource, signal: AbortSignal): Promise<Checkout> {
  const commit = bundles.commit ?? bundles.main.commit;
  const { fs, user, uploadUser } = options;
  const exec = options.exec ?? runAsCoord;
  const paths = pathsOf(options.dataDir, releaseId);
  const root = join(options.dataDir, ROOT_DIR_NAME);

  const run = async (command: CoordCommand, as: CoordUser | undefined, what: string): Promise<string> => {
    const done = await exec(command, as, signal);
    if (done.code !== 0) throw new Error(`${what} failed (exit ${done.code}): ${done.output.slice(-MAX_ERROR_CHARS)}`);
    return done.output;
  };
  const clone = (bundle: string, target: string, home: string, as: CoordUser | undefined): Promise<string> =>
    run({ args: ['git', 'clone', '--quiet', '--branch', 'main', bundle, target], cwd: paths.dir, env: envFor(home), timeoutMs: CLONE_TIMEOUT_MS }, as, 'git clone');
  const ownedDir = (dir: string, owner: CoordUser | undefined): void => {
    fs.mkdirNew(dir, COORD_DIR_MODE);
    fs.chmod(dir, COORD_DIR_MODE);
    if (owner !== undefined) fs.chown(dir, owner.uid, owner.gid);
  };

  const shareWithUploader = async (dir: string): Promise<void> => {
    if (uploadUser === undefined) return;
    const env = envFor(paths.reviewHome);
    await run({ args: ['chgrp', '-R', String(uploadUser.gid), dir], cwd: paths.dir, env, timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'chgrp');
    await run({ args: ['chmod', '-R', 'g+rX,g-w,o-rwx', dir], cwd: paths.dir, env, timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'chmod');
  };
  const running = new Set<number>();
  const remove = (): void => {
    if (running.size === 0) rmSync(paths.dir, { recursive: true, force: true });
  };
  const git = gitRunner({ cwd: paths.review, env: envFor(paths.reviewHome), globalArgs: ['--no-replace-objects'], signal });

  try {
    for (const dir of [root, paths.dir]) {
      fs.mkdir(dir, RUNS_DIR_MODE);
      fs.chmod(dir, RUNS_DIR_MODE);
    }
    for (const dir of [paths.reviewHome, paths.review, paths.upload]) {
      fs.mkdirNew(dir, COORD_DIR_MODE);
      fs.chmod(dir, COORD_DIR_MODE);
    }
    await clone(bundles.main.bundlePath, paths.review, paths.reviewHome, undefined);
    fs.mkdir(join(paths.review, '.git', 'info'), COORD_DIR_MODE);
    fs.writeNewFile(join(paths.review, '.git', 'info', 'attributes'), BINARY_BY_CONTENT_ONLY, COORD_DIR_MODE);
    if ((await git(['rev-parse', 'HEAD'])) !== bundles.main.commit) throw new Error('the checkout is not the pinned commit');
    if (commit !== bundles.main.commit) {
      await git(['merge-base', '--is-ancestor', commit, 'HEAD']);
      await git(['checkout', '--quiet', '--detach', commit]);
    }
    await clone(bundles.tool.bundlePath, paths.tool, paths.reviewHome, undefined);
    await shareWithUploader(paths.tool);
    ownedDir(paths.work, user);
    ownedDir(paths.prepareHome, user);
    copyCoordFile(bundles.main.bundlePath, paths.bundle);
    if (user !== undefined) fs.chown(paths.bundle, user.uid, user.gid);
    await clone(paths.bundle, paths.repo, paths.prepareHome, user);
    if (commit !== bundles.main.commit) {
      await run({ args: ['git', 'checkout', '--quiet', '--detach', commit], cwd: paths.repo, env: envFor(paths.prepareHome), timeoutMs: CLONE_TIMEOUT_MS }, user, 'git checkout');
    }
  } catch (error) {
    remove();
    throw error;
  }

  const stopProcessesOf = async (owner: CoordUser | undefined, home: string): Promise<void> => {
    if (owner === undefined) return;
    running.add(owner.uid);
    const killed = await exec({ args: KILL_ALL_COORD_PROCESSES, cwd: '/', env: envFor(home), timeoutMs: MINUTE_MS }, owner, AbortSignal.timeout(MINUTE_MS));
    if (killed.code !== 0 && !killed.output.includes(NO_PROCESS_LEFT)) throw new Error(`the release user's processes could not be killed: ${killed.output.slice(-MAX_ERROR_CHARS)}`);
    await waitForExit(owner.uid, options.processesOf ?? ((uid) => processesOf(uid, '/proc')));
    running.delete(owner.uid);
  };

  const runScripts = async (command: string[]): Promise<void> => {
    if (command.length === 0) return;
    const asReleaser = (args: string[], timeoutMs: number): Promise<string> =>
      run({ args, cwd: paths.repo, env: envFor(paths.prepareHome), timeoutMs }, user, args.join(' '));
    if ((await git(['ls-tree', '--name-only', 'HEAD', 'package-lock.json'])) !== '') await asReleaser(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], INSTALL_TIMEOUT_MS);
    await asReleaser(command, PREPARE_TIMEOUT_MS);
  };

  const assembleUpload = async (include: string[]): Promise<void> => {
    await clone(bundles.main.bundlePath, paths.upload, paths.reviewHome, undefined);
    if (commit !== bundles.main.commit) {
      await run({ args: ['git', 'checkout', '--quiet', '--detach', commit], cwd: paths.upload, env: envFor(paths.reviewHome), timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'git checkout');
    }
    copyBuildOutputs(paths.repo, paths.upload, include);
    ownedDir(paths.uploadHome, uploadUser);
    if (uploadUser === undefined) return;
    await run({ args: ['chown', '-R', `${uploadUser.uid}:${uploadUser.gid}`, paths.upload], cwd: paths.dir, env: envFor(paths.reviewHome), timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'chown');
  };

  return {
    dir: paths.dir,
    git,
    remove,
    async prepare() {
      const descriptor: unknown = JSON.parse(await git(['show', 'HEAD:keg.json']));
      try {
        await runScripts(textList(descriptor, 'prepare'));
      } finally {
        await stopProcessesOf(user, paths.prepareHome);
      }
      await assembleUpload(textList(descriptor, 'include'));
    },
    async upload({ service, token, kegUrl, agent, sourceTask, releaseId: id, redact }) {
      const descriptor: unknown = JSON.parse(await git(['show', 'HEAD:keg.json']));
      if (!isRecord(descriptor) || descriptor['service'] !== service) throw new Error(`keg.json does not name the service ${service}`);
      const payload = { project_path: paths.upload, idempotency_key: `bullpen-release-${id}`, expected_commit: commit, source_task: sourceTask };
      const library = join(paths.tool, 'services', 'keg-config');
      const env = {
        ...envFor(paths.uploadHome),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: '/dev/null',
        GIT_CONFIG_KEY_1: 'core.fsmonitor',
        GIT_CONFIG_VALUE_1: 'false',
        PYTHONDONTWRITEBYTECODE: '1',
        KEG_URL: kegUrl,
        KEG_TOKEN: token,
        KEG_AGENT: agent,
        KEG_PROJECT_ROOTS: JSON.stringify([paths.upload]),
        WORKBENCH_TASK_ID: sourceTask,
      };
      const args = ['python3', '-B', '-s', '-m', 'keg_config.client', 'build-prepared', JSON.stringify(payload)];
      try {
        const output = await run({ args, cwd: library, env, timeoutMs: UPLOAD_TIMEOUT_MS }, uploadUser, 'the Manta upload');
        const job: unknown = JSON.parse(output.slice(output.indexOf('{')));
        if (!isRecord(job) || typeof job['id'] !== 'string') throw new Error('the Manta upload named no build job');
        return job['id'];
      } catch (error) {
        throw new Error(redact(error instanceof Error ? error.message : String(error)), { cause: error });
      } finally {
        await stopProcessesOf(uploadUser, paths.uploadHome);
      }
    },
  };
}
