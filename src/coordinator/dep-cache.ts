/**
 * BULLPEN-94 (Factory 7): ready-made npm dependencies, so a run starts with `node_modules` in place instead of the
 * coordinator spending a cold `npm ci` (15-30 s for bullpen) and turns finding out that it has to.
 *
 * One snapshot per project and lockfile, `${data}/dep-cache/<project>/<sha256 of package-lock.json>/node_modules`:
 * - Built by the deps user (BULLPEN_DEPS_UID/GID), which no coordinator shares, with `npm ci --ignore-scripts` in a
 *   fresh dir: no package code runs, and only lockfiles whose every package comes from the npm registry with a
 *   sha512 integrity are accepted, so the snapshot holds exactly the bytes the lockfile pins.
 * - Then handed to Bullpen (chown) and made read-only for everyone else, before it moves into place. No run, of this
 *   project or another, can write to a snapshot or its build dir; the build's npm download cache goes with the build dir.
 * - Each run gets its own full copy (never a hard link or symlink), made as the run's user; install scripts then run
 *   in that copy only (`npm rebuild`), as `npm ci` would have run them. What a run does to its copy stays in it.
 * At most KEEP_PER_PROJECT snapshots stay per project (Jonas's Docker space, INFRA-78).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { abortAfter } from '../async.js';
import type { CoordUser } from '../config.js';
import { errorMessage } from '../errors.js';
import type { FsOps } from '../fs-ops.js';
import { KILL_ALL_COORD_PROCESSES, removeTreeCommand } from './coord-exec.js';
import type { CoordExec, CoordExecResult } from './coord-exec.js';

const CACHE_DIR_NAME = 'dep-cache';
const NPM_CACHE_DIR_NAME = '.npm';
const BUILD_PREFIX = 'build-';
const MODULES = 'node_modules';
const LOCKFILE = 'package-lock.json';
const MANIFEST = 'package.json';
const USED_FILE = 'used';
const KEEP_PER_PROJECT = 2;
const PUBLIC_DIR_MODE = 0o755;
const PRIVATE_DIR_MODE = 0o700;
const PUBLIC_FILE_MODE = 0o644;
const MAX_LOCKFILE_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SPAWN_FAILED_CODE = 1;
const REGISTRY = 'https://registry.npmjs.org/';
const INTEGRITY_PREFIX = 'sha512-';
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const LOCKFILE_VERSIONS: readonly unknown[] = [2, 3];
const REASON_MAX_CHARS = 200;
/**
 * The root package's own lifecycle scripts: `npm ci` runs them but `npm rebuild` does not, so a project with any is
 * refused a snapshot and installs as before (release reviewer finding on BULLPEN-94).
 */
const ROOT_INSTALL_SCRIPTS: readonly string[] = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
/** How long a run waits behind other runs' cache work before it installs on its own (release reviewer finding on BULLPEN-94). */
export const DEPS_QUEUE_WAIT_MS = 2 * 60_000;
const QUEUE_BUSY: DepsResult = { outcome: 'refused', reason: 'the dependency cache was busy with other runs' };

/**
 * - `none`: no root `package-lock.json`, or `node_modules` is already there: nothing done.
 * - `hit`: copied from an existing snapshot. `built`: the snapshot was built for this run, then copied.
 * - `refused`: the lockfile is not one a snapshot may be built from (the coordinator installs as before).
 * - `failed`: the build, the copy or the install scripts failed; the run's `node_modules` is removed again.
 */
export type DepsOutcome = 'none' | 'hit' | 'built' | 'refused' | 'failed';

export interface DepsResult {
  outcome: DepsOutcome;
  reason?: string;
}

export interface DepsRunInput {
  project: string;
  worktreeDir: string;
  /** The run's own HOME: `npm rebuild` writes its logs there, never in the cache. */
  homeDir: string;
}

/** Readies one run's dependencies; never rejects. */
export type DepsReadier = (input: DepsRunInput) => Promise<DepsResult>;

/** A command as the deps user with exactly `env`. */
export type DepsExec = (args: string[], cwd: string, env: Record<string, string>) => Promise<CoordExecResult>;

export interface DepCacheDeps {
  dataDir: string;
  fs: FsOps;
  /** The deps user: owns only the build dir and its npm cache while a build runs. */
  depsUser: CoordUser;
  /** Bullpen's own uid/gid: every finished snapshot is chowned to it. */
  owner: CoordUser;
  depsExec: DepsExec;
  /** As Bullpen itself: chown, chmod, mv and rm of paths under the cache only. */
  bullpenExec: CoordExec;
  /** As the run's user: the copy into the worktree, `npm rebuild`, and removing a failed copy. */
  runExec: CoordExec;
  /** How long a run waits for its turn; default DEPS_QUEUE_WAIT_MS. */
  queueWaitMs?: number;
}

export function depCacheDirFor(dataDir: string): string {
  return join(dataDir, CACHE_DIR_NAME);
}

/** The root package.json's own install scripts, which `npm rebuild` would not run; unreadable JSON counts as none. */
function rootInstallScripts(manifest: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return [];
  }
  const scripts = typeof parsed === 'object' && parsed !== null ? (parsed as { scripts?: unknown }).scripts : undefined;
  if (typeof scripts !== 'object' || scripts === null) return [];
  return ROOT_INSTALL_SCRIPTS.filter((name) => typeof (scripts as Record<string, unknown>)[name] === 'string');
}

/** Why no snapshot may be built from this lockfile, or undefined; `scripts` when a package has install scripts. */
export function lockfileRefusal(text: string): { refusal: string } | { scripts: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { refusal: 'the lockfile is not JSON' };
  }
  const lock = parsed as { lockfileVersion?: unknown; packages?: unknown };
  if (!LOCKFILE_VERSIONS.includes(lock.lockfileVersion)) return { refusal: 'lockfileVersion is not 2 or 3' };
  if (typeof lock.packages !== 'object' || lock.packages === null) return { refusal: 'the lockfile has no packages' };
  let scripts = false;
  for (const [path, raw] of Object.entries(lock.packages)) {
    if (path === '') continue;
    const entry = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    if (!path.startsWith(`${MODULES}/`) || entry['link'] === true) return { refusal: `${path} is not a registry package` };
    if (entry['hasInstallScript'] === true) scripts = true;
    // A bundled package ships inside its parent's tarball, which the parent's integrity covers.
    if (entry['inBundle'] === true) continue;
    const resolved = entry['resolved'];
    const integrity = entry['integrity'];
    if (typeof resolved !== 'string' || !resolved.startsWith(REGISTRY)) return { refusal: `${path} does not come from the npm registry` };
    if (typeof integrity !== 'string' || !integrity.startsWith(INTEGRITY_PREFIX)) return { refusal: `${path} has no sha512 integrity` };
  }
  return { scripts };
}

function failedStep(step: string, result: CoordExecResult): string | undefined {
  if (result.code === 0) return undefined;
  const why = (result.spawnError ?? result.stderr.trim().split('\n').pop() ?? '').slice(0, REASON_MAX_CHARS);
  return `${step} exited ${result.code}${why === '' ? '' : `: ${why}`}`;
}

/** Linux (GNU) and macOS (BSD) tools disagree on flags. Linux keeps exactly the flags it always had; macOS gets the same effect without the ones it rejects. */
const ON_MACOS = process.platform === 'darwin';

/** GNU tools take `--` to end the options. macOS chown rejects it after the owner operand, so it is left out there; the paths are absolute, so nothing can start with a dash. */
function endOfOptions(): string[] {
  return ON_MACOS ? [] : ['--'];
}

/** The move that lands the built modules at the snapshot. GNU `mv -T` never moves into an existing folder; BSD mv has no -T, so macOS first refuses a target that already exists. */
function moveCommand(fs: FsOps, from: string, to: string): string[] {
  if (!ON_MACOS) return ['mv', '-T', '--', from, to];
  if (fs.kind(to) !== 'missing') throw new Error(`${to} already exists, so the snapshot is not moved over it`);
  return ['mv', from, to];
}

/** Copy of a snapshot: GNU keeps mode and links with --preserve; BSD cp takes -p, which keeps the same modes. */
function copyCommand(snapshot: string, target: string): string[] {
  if (ON_MACOS) return ['cp', '-R', '-P', '-p', snapshot, target];
  return ['cp', '-R', '-P', '--preserve=mode,links', '--', snapshot, target];
}

export function createDepsReadier(deps: DepCacheDeps): DepsReadier {
  const { fs, dataDir } = deps;
  const root = depCacheDirFor(dataDir);
  let tail: Promise<unknown> = Promise.resolve();

  async function asBullpen(step: string, args: string[]): Promise<void> {
    const failure = failedStep(step, await deps.bullpenExec(args, root));
    if (failure !== undefined) throw new Error(failure);
  }

  /** Builds the snapshot of `lockfile` at `snapDir`; the build dir is always removed. */
  async function build(snapDir: string, manifest: string, lockfile: string): Promise<void> {
    const buildDir = join(root, `${BUILD_PREFIX}${randomBytes(8).toString('hex')}`);
    fs.mkdirNew(buildDir, PRIVATE_DIR_MODE);
    try {
      const home = join(buildDir, 'home');
      fs.mkdirNew(home, PRIVATE_DIR_MODE);
      fs.writeNewFile(join(buildDir, MANIFEST), manifest, PUBLIC_FILE_MODE);
      fs.writeNewFile(join(buildDir, LOCKFILE), lockfile, PUBLIC_FILE_MODE);
      for (const dir of [buildDir, home]) fs.chown(dir, deps.depsUser.uid, deps.depsUser.gid);
      const env: Record<string, string> = {
        HOME: home,
        // Its own download cache, removed with the build dir: no cache outlives a build or grows on Jonas's disk.
        npm_config_cache: join(home, NPM_CACHE_DIR_NAME),
        npm_config_ignore_scripts: 'true',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      };
      if (process.env['PATH'] !== undefined) env['PATH'] = process.env['PATH'];
      const installed = await deps.depsExec(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], buildDir, env);
      // Nothing the deps user started may outlive the build and write to the snapshot after the chown.
      await deps.depsExec([...KILL_ALL_COORD_PROCESSES], buildDir, env);
      const failure = failedStep('npm ci', installed);
      if (failure !== undefined) throw new Error(failure);
      const modules = join(buildDir, MODULES);
      if (fs.kind(modules) !== 'directory') throw new Error('npm ci made no node_modules');
      await asBullpen('chown', ['chown', '-R', '-P', `${deps.owner.uid}:${deps.owner.gid}`, ...endOfOptions(), modules]);
      await asBullpen('chmod', ['chmod', '-R', 'u+rwX,go+rX,go-w', ...endOfOptions(), modules]);
      fs.mkdir(snapDir, PUBLIC_DIR_MODE);
      await asBullpen('mv', moveCommand(fs, modules, join(snapDir, MODULES)));
    } finally {
      await deps.bullpenExec(removeTreeCommand(buildDir), root);
    }
  }

  /** Keeps the KEEP_PER_PROJECT most recently used snapshots of the project, and no stale build dir. */
  async function prune(projectDir: string): Promise<void> {
    for (const entry of fs.listDir(root)) {
      if (entry.name.startsWith(BUILD_PREFIX)) await deps.bullpenExec(removeTreeCommand(join(root, entry.name)), root);
    }
    const used = (name: string): number => fs.listDir(join(projectDir, name)).find((e) => e.name === USED_FILE)?.mtimeMs ?? 0;
    const snapshots = fs.listDir(projectDir).filter((e) => e.kind === 'directory').map((e) => ({ name: e.name, used: used(e.name) }));
    snapshots.sort((a, b) => b.used - a.used);
    for (const old of snapshots.slice(KEEP_PER_PROJECT)) await deps.bullpenExec(removeTreeCommand(join(projectDir, old.name)), root);
  }

  async function ready(input: DepsRunInput): Promise<DepsResult> {
    const lockPath = join(input.worktreeDir, LOCKFILE);
    const target = join(input.worktreeDir, MODULES);
    if (fs.kind(lockPath) !== 'file' || fs.kind(target) !== 'missing') return { outcome: 'none' };
    if (!SAFE_NAME.test(input.project)) return { outcome: 'refused', reason: 'the project name is not a safe dir name' };
    if (fs.kind(join(input.worktreeDir, MANIFEST)) !== 'file') return { outcome: 'refused', reason: 'no package.json' };
    // Both read through O_NOFOLLOW: the worktree is the run's to write, so a symlink here is refused, never read.
    const lockfile = fs.readFile(lockPath, MAX_LOCKFILE_BYTES);
    const manifest = fs.readFile(join(input.worktreeDir, MANIFEST), MAX_MANIFEST_BYTES);
    const checked = lockfileRefusal(lockfile);
    if ('refusal' in checked) return { outcome: 'refused', reason: checked.refusal };
    const rootScripts = rootInstallScripts(manifest);
    if (rootScripts.length > 0) return { outcome: 'refused', reason: `package.json has its own install scripts (${rootScripts.join(', ')})` };
    fs.mkdir(root, PUBLIC_DIR_MODE);
    const projectDir = join(root, input.project);
    fs.mkdir(projectDir, PUBLIC_DIR_MODE);
    const snapDir = join(projectDir, createHash('sha256').update(lockfile).digest('hex'));
    const snapshot = join(snapDir, MODULES);
    const built = fs.kind(snapshot) !== 'directory';
    if (built) await build(snapDir, manifest, lockfile);
    fs.writeFile(join(snapDir, USED_FILE), new Date().toISOString(), PUBLIC_FILE_MODE);
    if (built) await prune(projectDir);
    const copied = failedStep('copy', await deps.runExec(copyCommand(snapshot, target), input.worktreeDir));
    const rebuilt = copied !== undefined || !checked.scripts
      ? undefined
      : failedStep('npm rebuild', await deps.runExec(['env', `HOME=${input.homeDir}`, 'npm', 'rebuild', '--no-audit', '--no-fund', '--loglevel=error'], input.worktreeDir));
    const failure = copied ?? rebuilt;
    if (failure === undefined) return { outcome: built ? 'built' : 'hit' };
    await deps.runExec(removeTreeCommand(target), input.worktreeDir);
    return { outcome: 'failed', reason: failure };
  }

  return (input) => {
    // One at a time: builds share the deps user (its kill-all) and prunes must not race a copy. A run that waits longer
    // than queueWaitMs for its turn gives it up and installs on its own, so a few cold builds never stall other runs.
    let started = false;
    let gaveUp = false;
    // A ref'd deadline: it keeps the process alive while the run waits, and is cancelled once the run's turn comes.
    const deadline = abortAfter(deps.queueWaitMs ?? DEPS_QUEUE_WAIT_MS);
    const waited = new Promise<DepsResult>((resolve) => {
      deadline.abort.signal.addEventListener('abort', () => {
        if (started) return;
        gaveUp = true;
        resolve(QUEUE_BUSY);
      }, { once: true });
    });
    const result = tail.then(() => {
      deadline.cancel();
      if (gaveUp) return QUEUE_BUSY;
      started = true;
      return ready(input);
    }).catch((error: unknown): DepsResult => ({ outcome: 'failed', reason: errorMessage(error).slice(0, REASON_MAX_CHARS) }));
    tail = result;
    return Promise.race([result, waited]);
  };
}

/** The deps user's commands: exactly `env`, its uid/gid, a long timeout for a cold install. */
export function createDepsExec(user: CoordUser): DepsExec {
  return (args, cwd, env) => new Promise((resolve) => {
    const [command, ...rest] = args;
    if (command === undefined) {
      resolve({ code: SPAWN_FAILED_CODE, stdout: '', stderr: 'empty command', spawnError: 'empty command' });
      return;
    }
    execFile(command, rest, { cwd, env, uid: user.uid, gid: user.gid, timeout: BUILD_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
        return;
      }
      const code = (error as { code?: unknown }).code;
      resolve(typeof code === 'number' ? { code, stdout, stderr } : { code: SPAWN_FAILED_CODE, stdout, stderr, spawnError: typeof code === 'string' ? code : 'exec failed' });
    });
  });
}
