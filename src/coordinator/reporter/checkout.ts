import { execFile } from 'node:child_process';
import { chownSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CoordUser } from '../../config.js';
import { NOTE_AREAS, RESULT_FILE, WORK_BRANCH, WORK_REF } from './files.js';
import type { Workspace } from './files.js';

const GIT_TIMEOUT_MS = 300_000;
const GIT_MAX_BYTES = 32 * 1024 * 1024;
const OWNER_DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const run = promisify(execFile);

export interface Checkout {
  repoDir: string;
  outDir: string;
  homeDir: string;
  noteDirs: Record<(typeof NOTE_AREAS)[number], string>;
  bundleFile: string;
  env: Record<string, string>;
  user: CoordUser | undefined;
  base: string | undefined;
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

function own(path: string, user: CoordUser | undefined): void {
  if (user !== undefined) chownSync(path, user.uid, user.gid);
}

function makeDir(path: string, user: CoordUser | undefined): string {
  mkdirSync(path, { mode: OWNER_DIR_MODE });
  own(path, user);
  return path;
}

export function createCheckout(env: Record<string, string>, user: CoordUser | undefined): Checkout {
  const root = mkdtempSync(join(tmpdir(), 'job-'));
  own(root, user);
  const memory = makeDir(join(root, 'memory'), user);
  return {
    repoDir: makeDir(join(root, 'repo'), user),
    outDir: makeDir(join(root, 'out'), user),
    homeDir: makeDir(join(root, 'home'), user),
    noteDirs: { project: makeDir(join(memory, 'project'), user), shared: makeDir(join(memory, 'shared'), user) },
    bundleFile: join(root, 'out', 'work.bundle'),
    env,
    user,
    base: undefined,
  };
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
  own(path, checkout.user);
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
  if (workspace.bundle === undefined) return;
  const earlier = join(checkout.outDir, 'earlier.bundle');
  writeInput(checkout, earlier, Buffer.from(workspace.bundle, 'base64'));
  await git(checkout, ['fetch', '--quiet', '--no-tags', earlier, WORK_REF]);
  await git(checkout, ['reset', '--quiet', '--hard', 'FETCH_HEAD']);
}
