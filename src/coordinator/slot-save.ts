import { join } from 'node:path';
import { errorMessage } from '../errors.js';
import type { FsOps } from '../fs-ops.js';
import { copyCoordFile } from './guarded-push.js';
import { SAVED_WORK_DIR_MODE } from './paths.js';
import { saveUnpushedBranch } from './worktree.js';
import type { GitRunner, SaveUnpushedOutcome } from './worktree.js';

const OUTGOING_BUNDLE_NAME = '.saved.bundle';
const UNPUSHED = ['--all', '--not', '--remotes'];
const MAX_STDERR_CHARS = 500;

export interface SlotSave {
  git: GitRunner;
  fs: FsOps;
  repoDir: string;
  workDir: string;
  worktreeDir: string;
  savedDir: string;
  ticketId: string;
  runId: string;
}

async function gitOutput(git: GitRunner, args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd);
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${result.code}): ${result.stderr.slice(0, MAX_STDERR_CHARS)}`);
  return result.stdout.trim();
}

function keepForBullpen(save: SlotSave, outgoing: string): string {
  save.fs.mkdir(save.savedDir, SAVED_WORK_DIR_MODE);
  save.fs.chmod(save.savedDir, SAVED_WORK_DIR_MODE);
  const kept = join(save.savedDir, `${save.ticketId}-${save.runId}.bundle`);
  copyCoordFile(outgoing, kept);
  return kept;
}

export async function bundleUnpushedWork(save: SlotSave): Promise<SaveUnpushedOutcome> {
  if (save.fs.kind(save.repoDir) === 'missing') return { kind: 'none' };
  const saved = await saveUnpushedBranch(save.git, save.repoDir, save.ticketId, save.runId, save.worktreeDir);
  if (saved.kind === 'failed') return saved;
  try {
    const commits = Number(await gitOutput(save.git, ['rev-list', '--count', ...UNPUSHED], save.repoDir));
    if (commits === 0) return { kind: 'none' };
    const outgoing = join(save.workDir, OUTGOING_BUNDLE_NAME);
    await gitOutput(save.git, ['bundle', 'create', '--quiet', outgoing, ...UNPUSHED], save.repoDir);
    const bundle = keepForBullpen(save, outgoing);
    const found = saved.kind === 'saved' ? saved : { branches: [], uncommitted: false };
    return { kind: 'saved', branches: found.branches, commits, uncommitted: found.uncommitted, bundle };
  } catch (error) {
    return { kind: 'failed', message: errorMessage(error) };
  }
}
