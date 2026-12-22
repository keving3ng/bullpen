import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** BULLPEN-307: files whose change is visual work: components, stylesheets, markup, templates and images. */
const VISUAL_PATH = /\.(tsx|jsx|css|scss|sass|less|html|htm|svg|png|jpe?g|gif|webp|ico|vue|svelte|ejs|hbs)$/i;

const execFileAsync = promisify(execFile);

export function isVisualPath(path: string): boolean {
  return VISUAL_PATH.test(path);
}

/** Files the run has changed against `baseRef`, committed or not. Throws when git cannot say, so the caller can fail safe. */
export async function changedFiles(worktreeDir: string, baseRef: string): Promise<string[]> {
  const [diff, untracked] = await Promise.all([
    execFileAsync('git', ['-C', worktreeDir, 'diff', '--name-only', baseRef]),
    execFileAsync('git', ['-C', worktreeDir, 'ls-files', '--others', '--exclude-standard']),
  ]);
  return [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')].filter((path) => path !== '');
}
