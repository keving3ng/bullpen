import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { KILL_ALL_COORD_PROCESSES } from '../coordinator/coord-exec.js';
import { copyCoordFile } from '../coordinator/guarded-push.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { COORD_DIR_MODE, RUNS_DIR_MODE } from '../coordinator/paths.js';
import type { FsOps } from '../fs-ops.js';
import { gitRunner } from '../selfdeploy/process.js';
import type { GitRunner } from '../selfdeploy/run.js';
import { isRecord } from '../errors.js';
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

export type ReleaseExec = typeof runAsCoord;

export interface CheckoutOptions {
  dataDir: string;
  user: CoordUser | undefined;
  fs: FsOps;
  exec?: ReleaseExec;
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
    uploadHome: join(work, 'upload-home'),
  };
}

function envFor(home: string): Record<string, string> {
  return { HOME: home, PATH: process.env['PATH'] ?? '', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
}

function prepareCommand(descriptor: unknown): string[] {
  const command: unknown = isRecord(descriptor) ? (descriptor['prepare'] ?? []) : undefined;
  if (!Array.isArray(command) || !command.every((part) => typeof part === 'string')) throw new Error('keg.json has no readable prepare command');
  return command;
}

export function removeCheckouts(dataDir: string): void {
  rmSync(join(dataDir, ROOT_DIR_NAME), { recursive: true, force: true });
}

export interface CheckoutSource {
  main: SeedBundle;
  tool: SeedBundle;
  commit?: string;
}

export async function openCheckout(options: CheckoutOptions, releaseId: string, bundles: CheckoutSource, signal: AbortSignal): Promise<Checkout> {
  const commit = bundles.commit ?? bundles.main.commit;
  const { fs, user } = options;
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
  const ownedDir = (dir: string): void => {
    fs.mkdirNew(dir, COORD_DIR_MODE);
    fs.chmod(dir, COORD_DIR_MODE);
    if (user !== undefined) fs.chown(dir, user.uid, user.gid);
  };

  const shareWithReleaser = async (dir: string): Promise<void> => {
    if (user === undefined) return;
    const env = envFor(paths.reviewHome);
    await run({ args: ['chgrp', '-R', String(user.gid), dir], cwd: paths.dir, env, timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'chgrp');
    await run({ args: ['chmod', '-R', 'g+rX,g-w,o-rwx', dir], cwd: paths.dir, env, timeoutMs: CLONE_TIMEOUT_MS }, undefined, 'chmod');
  };
  const remove = (): void => rmSync(paths.dir, { recursive: true, force: true });
  const git = gitRunner({ cwd: paths.review, env: envFor(paths.reviewHome), globalArgs: ['--no-replace-objects'], signal });

  try {
    for (const dir of [root, paths.dir]) {
      fs.mkdir(dir, RUNS_DIR_MODE);
      fs.chmod(dir, RUNS_DIR_MODE);
    }
    fs.mkdirNew(paths.reviewHome, COORD_DIR_MODE);
    await clone(bundles.main.bundlePath, paths.review, paths.reviewHome, undefined);
    fs.mkdir(join(paths.review, '.git', 'info'), COORD_DIR_MODE);
    fs.writeNewFile(join(paths.review, '.git', 'info', 'attributes'), BINARY_BY_CONTENT_ONLY, COORD_DIR_MODE);
    if ((await git(['rev-parse', 'HEAD'])) !== bundles.main.commit) throw new Error('the checkout is not the pinned commit');
    if (commit !== bundles.main.commit) {
      await git(['merge-base', '--is-ancestor', commit, 'HEAD']);
      await git(['checkout', '--quiet', '--detach', commit]);
    }
    await clone(bundles.tool.bundlePath, paths.tool, paths.reviewHome, undefined);
    await shareWithReleaser(paths.tool);
    ownedDir(paths.work);
    ownedDir(paths.prepareHome);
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

  const stopReleaseProcesses = async (): Promise<void> => {
    if (user === undefined) return;
    await exec({ args: KILL_ALL_COORD_PROCESSES, cwd: '/', env: envFor(paths.prepareHome), timeoutMs: MINUTE_MS }, user, signal);
  };

  return {
    dir: paths.dir,
    git,
    remove,
    async prepare() {
      const command = prepareCommand(JSON.parse(await git(['show', 'HEAD:keg.json'])));
      if (command.length === 0) return;
      const asReleaser = (args: string[], timeoutMs: number): Promise<string> =>
        run({ args, cwd: paths.repo, env: envFor(paths.prepareHome), timeoutMs }, user, args.join(' '));
      try {
        if ((await git(['ls-tree', '--name-only', 'HEAD', 'package-lock.json'])) !== '') await asReleaser(['npm', 'ci', '--no-audit', '--no-fund'], INSTALL_TIMEOUT_MS);
        await asReleaser(command, PREPARE_TIMEOUT_MS);
      } finally {
        await stopReleaseProcesses();
      }
    },
    async upload({ service, token, kegUrl, agent, sourceTask, releaseId: id, redact }) {
      const descriptor: unknown = JSON.parse(await git(['show', 'HEAD:keg.json']));
      if (!isRecord(descriptor) || descriptor['service'] !== service) throw new Error(`keg.json does not name the service ${service}`);
      ownedDir(paths.uploadHome);
      const payload = { project_path: paths.repo, idempotency_key: `bullpen-release-${id}`, expected_commit: commit, source_task: sourceTask };
      const library = join(paths.tool, 'services', 'keg-config');
      const env = {
        ...envFor(paths.uploadHome),
        PYTHONDONTWRITEBYTECODE: '1',
        KEG_URL: kegUrl,
        KEG_TOKEN: token,
        KEG_AGENT: agent,
        KEG_PROJECT_ROOTS: JSON.stringify([paths.work]),
        WORKBENCH_TASK_ID: sourceTask,
      };
      const args = ['python3', '-B', '-s', '-m', 'keg_config.client', 'build-prepared', JSON.stringify(payload)];
      try {
        const output = await run({ args, cwd: library, env, timeoutMs: UPLOAD_TIMEOUT_MS }, user, 'the Manta upload');
        const job: unknown = JSON.parse(output.slice(output.indexOf('{')));
        if (!isRecord(job) || typeof job['id'] !== 'string') throw new Error('the Manta upload named no build job');
        return job['id'];
      } catch (error) {
        throw new Error(redact(error instanceof Error ? error.message : String(error)), { cause: error });
      } finally {
        await stopReleaseProcesses();
      }
    },
  };
}
