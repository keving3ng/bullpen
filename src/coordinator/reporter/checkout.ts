import { execFile } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CoordUser } from '../../config.js';
import { keepBaseObjects } from './bundle.js';
import { NOTE_AREAS, RESULT_FILE, WORK_BRANCH, WORK_REF } from './files.js';
import type { Workspace } from './files.js';

const GIT_TIMEOUT_MS = 300_000;
const GIT_MAX_BYTES = 32 * 1024 * 1024;
const OWNER_DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SHARED_DIR_MODE = 0o2770;
const SHARED_FILE_MODE = 0o660;
const REPORTER_GID = 0;

const run = promisify(execFile);

export interface Checkout {
  repoDir: string;
  outDir: string;
  homeDir: string;
  noteDirs: Record<(typeof NOTE_AREAS)[number], string>;
  env: Record<string, string>;
  user: CoordUser | undefined;
  base: string | undefined;
  baseObjects: string | undefined;
}

export async function git(checkout: Checkout, args: readonly string[]): Promise<string> {
  const safe = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  const { stdout } = await run('git', [...safe, ...args], {
    cwd: checkout.repoDir,
    env: { ...checkout.env, HOME: checkout.homeDir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BYTES,
    ...checkout.user,
  });
  return stdout;
}

function handOver(path: string, mode: number, user: CoordUser | undefined): void {
  if (user === undefined) return;
  chmodSync(path, mode);
  chownSync(path, user.uid, REPORTER_GID);
}

function makeDir(path: string): string {
  mkdirSync(path, { mode: OWNER_DIR_MODE });
  return path;
}

export function createCheckout(env: Record<string, string>, user: CoordUser | undefined, parent: string): Checkout {
  const root = mkdtempSync(join(parent, 'job-'));
  const memory = makeDir(join(root, 'memory'));
  const checkout = {
    repoDir: makeDir(join(root, 'repo')),
    outDir: makeDir(join(root, 'out')),
    homeDir: makeDir(join(root, 'home')),
    noteDirs: { project: makeDir(join(memory, 'project')), shared: makeDir(join(memory, 'shared')) },
    env,
    user,
    base: undefined,
    baseObjects: undefined,
  };
  const dirs = [checkout.repoDir, checkout.outDir, checkout.homeDir, ...Object.values(checkout.noteDirs), memory, root];
  for (const dir of dirs) handOver(dir, SHARED_DIR_MODE, user);
  return checkout;
}

export function checkoutEnv(checkout: Checkout): Record<string, string> {
  return {
    HOME: checkout.homeDir,
    BULLPEN_RESULT_FILE: join(checkout.outDir, RESULT_FILE),
    BULLPEN_MEMORY_PROJECT: checkout.noteDirs.project,
    BULLPEN_MEMORY_SHARED: checkout.noteDirs.shared,
  };
}

function writeInput(checkout: Checkout, path: string, content: string | Buffer): void {
  writeFileSync(path, content, { flag: 'wx', mode: FILE_MODE });
  handOver(path, SHARED_FILE_MODE, checkout.user);
}

async function resolveBase(checkout: Checkout, baseRef: string): Promise<string> {
  const names = await git(checkout, ['for-each-ref', '--format=%(refname)', `refs/remotes/origin/${baseRef}`]);
  const ref = names.trim() === '' ? baseRef : `refs/remotes/origin/${baseRef}`;
  return (await git(checkout, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
}

export async function fillCheckout(checkout: Checkout, workspace: Workspace): Promise<void> {
  for (const note of workspace.notes ?? []) writeInput(checkout, join(checkout.noteDirs[note.area], note.name), note.text);
  await git(checkout, ['clone', '--quiet', '--no-checkout', '--', workspace.repo, '.']);
  checkout.base = await resolveBase(checkout, workspace.baseRef);
  await git(checkout, ['checkout', '--quiet', '-B', WORK_BRANCH, checkout.base]);
  checkout.baseObjects = keepBaseObjects(checkout.repoDir);
  if (workspace.bundle === undefined) return;
  const earlier = join(checkout.outDir, 'earlier.bundle');
  writeInput(checkout, earlier, Buffer.from(workspace.bundle, 'base64'));
  await git(checkout, ['fetch', '--quiet', '--no-tags', earlier, WORK_REF]);
  await git(checkout, ['reset', '--quiet', '--hard', 'FETCH_HEAD']);
}
