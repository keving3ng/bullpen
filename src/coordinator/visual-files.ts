import type { GitRunner } from './worktree.js';

/** BULLPEN-307: files whose change is visual work: components, stylesheets, markup, templates and images. */
const VISUAL_PATH = /\.(tsx|jsx|css|scss|sass|less|html|htm|svg|png|jpe?g|gif|webp|ico|vue|svelte|ejs|hbs)$/i;

export function isVisualPath(path: string): boolean {
  return VISUAL_PATH.test(path);
}

async function gitLines(git: GitRunner, args: string[], worktreeDir: string): Promise<string[]> {
  const result = await git(args, worktreeDir);
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} exited ${result.code}: ${result.stderr.trim()}`);
  return result.stdout.split('\n').filter((path) => path !== '');
}

/** Files the run has changed against `baseRef`, committed or not, read through the hardened git runner. Rejects when git cannot say. */
export async function changedFiles(git: GitRunner, worktreeDir: string, baseRef: string): Promise<string[]> {
  const committed = await gitLines(git, ['diff', '--name-only', baseRef], worktreeDir);
  const untracked = await gitLines(git, ['ls-files', '--others', '--exclude-standard'], worktreeDir);
  return [...committed, ...untracked];
}
